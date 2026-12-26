//! Durable mail translation keeps external requests off the reader and archive paths.
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{Duration as ChronoDuration, Utc};
use dom_query::Document;
use getrich_core::contracts::job_queue::compute_backoff_secs;
use getrich_core::mail_translation_contracts::MailTranslationProvider;
use getrich_db::integration_settings::Provider;
use getrich_db::jobs::{BackgroundJob, BackgroundJobQueue};
use getrich_db::mail_translation::{
    JOB_KIND, MailTranslationLease, MailTranslationScope, MailTranslationStore,
};
use getrich_db::pool::DbError;
use getrich_integrations::google_translate::{
    GoogleTranslateError, MAX_TRANSLATE_TOTAL_CHARS, build_google_translate_client, translate_v2,
};
use sqlx::postgres::PgListener;
use tokio::sync::watch;
use uuid::Uuid;

use crate::integration_settings::SavedGoogleTranslateSettings;
use crate::state::{AppState, notification_subject};

const LEASE_MS: i64 = 60_000;
const POLL: Duration = Duration::from_secs(15);
const PROVIDER_DEADLINE: Duration = Duration::from_secs(35);
const MAX_RESULT_BYTES: usize = 131_072;

#[derive(Debug)]
struct TranslationError {
    code: &'static str,
    retryable: bool,
}

fn failed(code: &'static str) -> TranslationError {
    TranslationError {
        code,
        retryable: false,
    }
}

fn temporary(code: &'static str) -> TranslationError {
    TranslationError {
        code,
        retryable: true,
    }
}

#[derive(Default)]
struct Cooldowns {
    google: Option<(Instant, &'static str)>,
    ai: Option<(Instant, &'static str)>,
}

impl Cooldowns {
    fn slot(&mut self, provider: MailTranslationProvider) -> &mut Option<(Instant, &'static str)> {
        match provider {
            MailTranslationProvider::Google => &mut self.google,
            MailTranslationProvider::Ai => &mut self.ai,
        }
    }

    fn check(
        &mut self,
        provider: MailTranslationProvider,
        automatic: bool,
    ) -> Result<(), TranslationError> {
        let slot = self.slot(provider);
        match *slot {
            Some((until, _)) if until <= Instant::now() => *slot = None,
            Some((_, "rate_limited")) => return Err(temporary("rate_limited")),
            Some((_, code)) if automatic => return Err(failed(code)),
            _ => {}
        }
        Ok(())
    }

    fn observe(
        &mut self,
        provider: MailTranslationProvider,
        outcome: &Result<String, TranslationError>,
    ) {
        match outcome {
            Ok(_) => *self.slot(provider) = None,
            Err(err) => {
                let seconds = match err.code {
                    "rate_limited" => 120,
                    "invalid_key" | "insufficient_access" => 60,
                    _ => return,
                };
                *self.slot(provider) =
                    Some((Instant::now() + Duration::from_secs(seconds), err.code));
            }
        }
    }
}

pub fn start(
    state: &Arc<AppState>,
    stop: watch::Receiver<bool>,
) -> Option<tokio::task::JoinHandle<()>> {
    let state = Arc::clone(state);
    let store = state.mail_translation.clone()?;
    let email = state.sessions.as_ref()?.super_admin_email()?;
    state.mail.as_ref()?;
    state.integrations.as_ref()?;
    let subject = notification_subject(&state.config, email);
    Some(tokio::spawn(run(state, store, subject, stop)))
}

async fn run(
    state: Arc<AppState>,
    store: MailTranslationStore,
    subject: String,
    mut stop: watch::Receiver<bool>,
) {
    let queue = store.queue();
    let google = build_google_translate_client();
    let mut cooldowns = Cooldowns::default();
    let channel = queue.notify_channel_name();
    let mut listener = if let Ok(mut listener) = PgListener::connect_with(store.pool()).await {
        listener.listen(&channel).await.is_ok().then_some(listener)
    } else {
        None
    };
    let mut poll = tokio::time::interval(POLL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut warn_at = None::<Instant>;
    while !*stop.borrow() {
        loop {
            if *stop.borrow() {
                return;
            }
            let result = match queue.claim(&[JOB_KIND], LEASE_MS).await {
                Ok(Some(job)) => {
                    process(
                        &state,
                        &store,
                        &queue,
                        &google,
                        &mut cooldowns,
                        &subject,
                        job,
                    )
                    .await
                }
                Ok(None) => break,
                Err(err) => Err(err),
            };
            if result.is_err() {
                if warn_at.is_none_or(|t| t.elapsed() >= Duration::from_secs(60)) {
                    warn_at = Some(Instant::now());
                    tracing::warn!("Mail translation queue is temporarily unavailable.");
                }
                break;
            }
        }
        tokio::select! {
            _ = stop.wait_for(|stopping| *stopping) => return,
            _ = poll.tick() => {}
            closed = async {
                match listener.as_mut() {
                    Some(listener) => listener.recv().await.is_err(),
                    None => std::future::pending().await,
                }
            } => {
                if closed {
                    listener = None;
                }
            }
        }
    }
}

async fn process(
    state: &AppState,
    store: &MailTranslationStore,
    queue: &BackgroundJobQueue,
    google: &reqwest::Client,
    cooldowns: &mut Cooldowns,
    subject: &str,
    job: BackgroundJob,
) -> Result<(), DbError> {
    let Some(token) = job.lease_token else {
        return Ok(());
    };
    let outcome = match (
        Uuid::parse_str(&job.subject_ref),
        state
            .integrations
            .as_ref()
            .and_then(|admin| admin.gmail.borrow().clone()),
    ) {
        (Ok(reference), Some(settings)) => {
            let scope = MailTranslationScope {
                subject,
                app_id: &settings.client_id,
                region: "google",
            };
            let lease = MailTranslationLease {
                reference,
                job: job.id,
                token,
            };
            translate_claim(state, store, google, cooldowns, scope, lease).await
        }
        _ => Err(failed("source_missing")),
    };
    match outcome {
        Ok(()) => {
            queue.finish(job.id, token, "succeeded", None, None).await?;
        }
        Err(err) => {
            let retry_at =
                (err.retryable && job.attempts < i32::from(job.max_attempts)).then(|| {
                    let base = if err.code == "rate_limited" { 120 } else { 20 };
                    Utc::now()
                        + ChronoDuration::seconds(compute_backoff_secs(
                            job.attempts.max(1),
                            base,
                            1800,
                        ) as i64)
                });
            queue
                .finish(job.id, token, "failed", Some(err.code), retry_at)
                .await?;
        }
    }
    Ok(())
}

async fn translate_claim(
    state: &AppState,
    store: &MailTranslationStore,
    google: &reqwest::Client,
    cooldowns: &mut Cooldowns,
    scope: MailTranslationScope<'_>,
    lease: MailTranslationLease,
) -> Result<(), TranslationError> {
    let source = store
        .source(scope, lease)
        .await
        .map_err(|_| temporary("storage_error"))?
        .ok_or_else(|| failed("settings_changed"))?;
    if source.done {
        // The result may have committed just before a worker restarted.
        return Ok(());
    }
    if source.too_large {
        return Err(failed("text_too_long"));
    }
    let raw_body = source.body.ok_or_else(|| failed("source_missing"))?;
    let nodes = extract_translation_nodes(&raw_body);
    if nodes.is_empty() {
        return Err(failed("empty_text"));
    }
    let total_chars: usize = nodes.iter().map(|n| n.text.chars().count()).sum();
    if total_chars > MAX_TRANSLATE_TOTAL_CHARS {
        return Err(failed("text_too_long"));
    }
    cooldowns.check(source.provider, source.automatic)?;
    let work = async {
        let translated_nodes = match source.provider {
            MailTranslationProvider::Google => {
                let admin = state
                    .integrations
                    .as_ref()
                    .ok_or_else(|| failed("missing_configuration"))?;
                let (_, settings) = admin
                    .store
                    .read::<SavedGoogleTranslateSettings>(Provider::GoogleTranslate)
                    .await
                    .map_err(|_| temporary("storage_error"))?
                    .ok_or_else(|| failed("missing_configuration"))?;
                if !settings.enabled {
                    return Err(failed("integration_disabled"));
                }
                let raw_texts: Vec<String> = nodes.iter().map(|n| n.text.clone()).collect();
                let answer = translate_v2(
                    google,
                    admin.google_translate_origin_override.as_deref(),
                    &settings.api_key,
                    &raw_texts,
                    None,
                    &source.target,
                )
                .await
                .map_err(|err| match err {
                    GoogleTranslateError::RateLimited(_) | GoogleTranslateError::Unavailable(_) => {
                        temporary(err.code())
                    }
                    _ => failed(err.code()),
                })?;
                if answer.translations.len() != nodes.len() {
                    return Err(temporary("invalid_response"));
                }
                nodes
                    .iter()
                    .zip(answer.translations)
                    .map(|(node, item)| crate::ai_translation::TranslationNode {
                        id: node.id.clone(),
                        text: item.translated_text,
                    })
                    .collect()
            }
            MailTranslationProvider::Ai => {
                let account_subject =
                    crate::ai_translation::account_subject_from_scope(scope.subject);
                let prefs = store
                    .preferences(scope.subject)
                    .await
                    .map_err(|_| temporary("storage_error"))?;
                crate::ai_translation::translate_nodes(
                    state,
                    account_subject,
                    &prefs,
                    &nodes,
                    &source.target,
                )
                .await
                .map_err(|err| TranslationError {
                    code: err.code,
                    retryable: err.retryable,
                })?
            }
        };
        serde_json::to_string(&serde_json::json!({
            "v": 2,
            "nodes": translated_nodes,
        }))
        .map_err(|_| temporary("invalid_response"))
    };
    let outcome = tokio::time::timeout(PROVIDER_DEADLINE, work)
        .await
        .map_err(|_| temporary("unavailable"))?;
    cooldowns.observe(source.provider, &outcome);
    let result = outcome?;
    let result = result.trim();
    if result.is_empty() || result.len() > MAX_RESULT_BYTES {
        return Err(temporary("invalid_response"));
    }
    if !store
        .save_result(scope, lease, result)
        .await
        .map_err(|_| temporary("storage_error"))?
    {
        return Err(failed("source_changed"));
    }
    Ok(())
}

fn clean_translation_document(html: &str) -> Document {
    // A DOM-only parser performs no requests, executes no scripts, and never includes
    // remote image/URL attributes, scripts, hidden elements or quoted history.
    // Visible signature text remains eligible; standalone delimiters are skipped.
    let doc = Document::from(html);
    doc.select("div.gmail_quote:has(blockquote,.gmail_attr),div.gmail_quote_container:has(blockquote,.gmail_attr)").remove();
    doc.select("head,script,style,template,noscript,svg,iframe,object,embed,form,[hidden],[aria-hidden='true' i],blockquote[type='cite' i],blockquote.gmail_quote").remove();
    if let (Some(body), Some(marker)) =
        (doc.body(), doc.select("div#divRplyFwdMsg").nodes().first())
        && marker.parent().is_some_and(|parent| parent.id == body.id)
        && marker.next_sibling().is_some()
    {
        let mut tail = Some(*marker);
        while let Some(node) = tail {
            tail = node.next_sibling();
            node.remove_from_parent();
        }
    }
    for node in doc.select("[style]").nodes() {
        if node
            .attr("style")
            .is_some_and(|style| hidden_inline_style(&style))
        {
            node.remove_from_parent();
        }
    }
    doc
}

fn is_signature_delimiter(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed == "--" || trimmed == "——"
}

fn push_translation_segment(out: &mut Vec<String>, raw: &str) {
    let trimmed = raw.trim();
    if !trimmed.is_empty() && !is_signature_delimiter(trimmed) {
        out.push(trimmed.to_owned());
    }
}

fn collect_visible_text_nodes(node: &dom_query::NodeRef<'_>, out: &mut Vec<String>) {
    if node.is_text() {
        push_translation_segment(out, &node.text());
        return;
    }
    for child in node.children() {
        collect_visible_text_nodes(&child, out);
    }
}

fn collect_plain_translation_segments(raw: &str, out: &mut Vec<String>) {
    // Matches wrapPlainTextBody: keep each line independent and linkify visible
    // URL text without mixing it with adjacent prose. Do not include blank
    // lines or standalone signature delimiters in the translation contract.
    static URL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)https?://[^\s<>"')]+|mailto:[^\s<>"')]+"#).unwrap()
    });
    for line in raw.lines() {
        let mut start = 0;
        for found in URL.find_iter(line) {
            push_translation_segment(out, &line[start..found.start()]);
            push_translation_segment(out, found.as_str());
            start = found.end();
        }
        push_translation_segment(out, &line[start..]);
    }
}

fn extract_translation_nodes(html: &str) -> Vec<crate::ai_translation::TranslationNode> {
    let doc = clean_translation_document(html);
    let mut raw_segments = Vec::new();
    if let Some(body) = doc.body() {
        if body.children().iter().all(|node| !node.is_element()) {
            collect_plain_translation_segments(&body.text(), &mut raw_segments);
        } else {
            collect_visible_text_nodes(&body, &mut raw_segments);
        }
    }
    raw_segments
        .into_iter()
        .enumerate()
        .map(|(index, text)| crate::ai_translation::TranslationNode {
            id: format!("n{index}"),
            text,
        })
        .collect()
}

#[cfg(test)]
fn translation_text(html: &str) -> String {
    if !html.contains(['<', '&']) {
        return html.trim().to_owned();
    }
    let doc = clean_translation_document(html);
    doc.body()
        .map(|body| body.formatted_text().to_string())
        .unwrap_or_default()
}

fn hidden_inline_style(style: &str) -> bool {
    style
        .split(';')
        .filter_map(|part| part.split_once(':'))
        .any(|(key, value)| {
            let value = value.split('!').next().unwrap_or("").trim();
            let key = key.trim();
            (key.eq_ignore_ascii_case("display") && value.eq_ignore_ascii_case("none"))
                || (key.eq_ignore_ascii_case("visibility")
                    && (value.eq_ignore_ascii_case("hidden")
                        || value.eq_ignore_ascii_case("collapse")))
                || (key.eq_ignore_ascii_case("mso-hide") && value.eq_ignore_ascii_case("all"))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cooldowns_isolate_providers_and_allow_credential_repair() {
        let (google, ai) = (MailTranslationProvider::Google, MailTranslationProvider::Ai);
        let mut cooldowns = Cooldowns::default();
        cooldowns.observe(google, &Err(failed("invalid_key")));
        assert!(cooldowns.check(google, true).is_err());
        assert!(cooldowns.check(google, false).is_ok());
        assert!(cooldowns.check(ai, true).is_ok());
        cooldowns.observe(google, &Ok("translated".into()));
        assert!(cooldowns.check(google, true).is_ok());
        cooldowns.observe(ai, &Err(temporary("rate_limited")));
        assert!(cooldowns.check(ai, false).unwrap_err().retryable);
        assert!(cooldowns.check(google, true).is_ok());
    }

    #[test]
    fn plain_translation_segments_match_linkified_reader_lines_and_signature() {
        let input =
            "First line\n\nSee https://example.test/proof then reply\n--\nSignature &amp; company";
        let nodes = extract_translation_nodes(input);
        assert_eq!(
            nodes
                .iter()
                .map(|node| (node.id.as_str(), node.text.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("n0", "First line"),
                ("n1", "See"),
                ("n2", "https://example.test/proof"),
                ("n3", "then reply"),
                ("n4", "Signature & company")
            ]
        );
        let html = "<p>First<br>Second</p><p>--</p><p>Signature</p>";
        assert_eq!(
            extract_translation_nodes(html)
                .into_iter()
                .map(|node| node.text)
                .collect::<Vec<_>>(),
            vec!["First", "Second", "Signature"]
        );
    }

    #[test]
    fn translation_input_excludes_markup_link_urls_hidden_and_quoted_content() {
        let html = r#"<head><style>style secret</style></head><p>Hello &amp; welcome</p>
          <p>New <a href="https://example.invalid/password">link</a>.</p>
          <img src="https://example.invalid/track"><script>script secret</script>
          <blockquote>editorial quote</blockquote><blockquote type="cite">quoted reply</blockquote><p hidden>secret</p>
          <p aria-hidden="TRUE">secret 2</p><div class="gmail_quote"><span class="gmail_attr">old mail</span></div>
          <p style="Display : NONE !important">secret 3</p><div id="divRplyFwdMsg">Header</div><p>Outlook reply</p>"#;
        assert_eq!(
            translation_text(html),
            "Hello & welcome\n\nNew link.\n\neditorial quote"
        );
    }
}
