use super::{Cloud, Error, Value, json, valid_id};

pub struct Template {
    pub id: String,
    pub name: String,
    pub language: String,
    pub category: String,
    pub status: String,
    pub reason: Option<String>,
    pub body: String,
    pub parameters: Option<usize>,
    pub(super) body_chars: usize,
}

fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str, Error> {
    v[k].as_str()
        .filter(|s| !s.is_empty())
        .ok_or(Error::UpstreamUnavailable)
}

// Only sequential positional BODY parameters. Named, media, OTP and dynamic button
// templates stay visible, but cannot be sent by this phase of the client.
fn slots(body: &str) -> Option<usize> {
    if body.trim().is_empty() || body.chars().count() > 1024 {
        return None;
    }
    let mut tail = body;
    let mut count = 0;
    while let Some((before, after)) = tail.split_once("{{") {
        if before.contains(['{', '}']) {
            return None;
        }
        count += 1;
        if count > 10 {
            return None;
        }
        tail = after.strip_prefix(&format!("{count}}}}}"))?;
    }
    (!tail.contains(['{', '}'])).then_some(count)
}

fn template(v: &Value) -> Result<Template, Error> {
    let parts = v["components"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let body = parts
        .iter()
        .find(|c| c["type"] == "BODY")
        .and_then(|c| c["text"].as_str())
        .unwrap_or_default();
    let supported = matches!(v["category"].as_str(), Some("MARKETING" | "UTILITY"))
        && parts.iter().filter(|p| p["type"] == "BODY").count() == 1
        && parts.iter().all(|c| {
            c["type"] == "BODY"
                || ((c["type"] == "HEADER" && c["format"] == "TEXT" || c["type"] == "FOOTER")
                    && c["text"].as_str().and_then(slots) == Some(0))
        });
    Ok(Template {
        id: field(v, "id")?.into(),
        name: field(v, "name")?.into(),
        language: field(v, "language")?.into(),
        category: field(v, "category")?.into(),
        status: field(v, "status")?.into(),
        reason: v["rejected_reason"]
            .as_str()
            .filter(|s| *s != "NONE")
            .map(|v| v.chars().take(180).collect()),
        // The displayed, confirmed and recorded text must include static text sent by Meta.
        body: ["HEADER", "BODY", "FOOTER"]
            .into_iter()
            .flat_map(|kind| {
                parts
                    .iter()
                    .filter(move |p| p["type"] == kind)
                    .filter_map(|p| p["text"].as_str())
            })
            .collect::<Vec<_>>()
            .join("\n"),
        parameters: supported.then(|| slots(body)).flatten(),
        body_chars: body.chars().count(),
    })
}

fn valid_values(values: &[String]) -> bool {
    values.iter().all(|s| {
        !s.trim().is_empty()
            && s.len() <= 256
            && !s.chars().any(char::is_control)
            && !s.contains(['{', '}'])
    })
}

fn valid_name_and_language(name: &str, language: &str) -> bool {
    !name.is_empty()
        && name.len() <= 512
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
        && (2..=12).contains(&language.len())
        && language
            .bytes()
            .all(|c| c.is_ascii_alphabetic() || c == b'_')
}

pub fn template_create(
    name: &str,
    language: &str,
    category: &str,
    body: &str,
    examples: &[String],
) -> Result<Value, Error> {
    let count = slots(body).ok_or(Error::InvalidTarget)?;
    if !valid_name_and_language(name, language)
        || name.len() > 128
        || !matches!(category, "UTILITY" | "MARKETING")
        || examples.len() != count
        || !valid_values(examples)
    {
        return Err(Error::InvalidTarget);
    }
    let mut component = json!({"type":"BODY","text":body});
    if count > 0 {
        component["example"] = json!({"body_text":[examples]})
    }
    Ok(json!({"name":name,"language":language,"category":category,"components":[component]}))
}

/// Keep the exact Graph payload used by existing send intents. Reconciliation
/// may reconstruct it locally, but new sends must still pass render_template.
pub fn template_identity(name: &str, language: &str, values: &[String]) -> Result<Value, Error> {
    if !valid_name_and_language(name, language) || values.len() > 10 || !valid_values(values) {
        return Err(Error::InvalidTarget);
    }
    let mut template = json!({"name":name,"language":{"code":language}});
    if !values.is_empty() {
        let parameters: Vec<_> = values
            .iter()
            .map(|text| json!({"type":"text","text":text}))
            .collect();
        template["components"] = json!([{"type":"body","parameters":parameters}]);
    }
    Ok(template)
}

pub fn render_template(t: &Template, values: &[String]) -> Result<(Value, String), Error> {
    if t.status != "APPROVED" || t.parameters.is_none() {
        return Err(Error::Conflict("whatsapp_template_changed"));
    }
    if Some(values.len()) != t.parameters {
        return Err(Error::InvalidTarget);
    }
    let template = template_identity(&t.name, &t.language, values)?;
    let mut preview = t.body.clone();
    for (index, text) in values.iter().enumerate() {
        preview = preview.replace(&format!("{{{{{}}}}}", index + 1), text);
    }
    if preview
        .chars()
        .count()
        .saturating_sub(t.body.chars().count().saturating_sub(t.body_chars))
        > 1024
    {
        return Err(Error::InvalidTarget);
    }
    Ok((template, preview))
}

impl Cloud<'_> {
    pub async fn find_template_at(
        &self,
        waba: &str,
        name: &str,
        id: &str,
        selected_page: Option<&str>,
    ) -> Result<Option<Template>, Error> {
        // Keep WABA membership authoritative even when the account has more
        // than 500 templates. A stale page may have moved after the preview.
        if let Some(cursor) = selected_page {
            let (rows, _) = self.templates(waba, Some(cursor)).await?;
            if let Some(found) = rows.into_iter().find(|t| t.name == name && t.id == id) {
                return Ok(Some(found));
            }
        }
        let mut after = None;
        for _ in 0..10 {
            let (rows, next) = self.templates(waba, after.as_deref()).await?;
            if let Some(found) = rows.into_iter().find(|t| t.name == name && t.id == id) {
                return Ok(Some(found));
            }
            if next.is_none() {
                return Ok(None);
            }
            if next == after {
                return Err(Error::UpstreamUnavailable);
            }
            after = next;
        }
        Err(Error::UpstreamUnavailable)
    }

    pub async fn templates(
        &self,
        waba: &str,
        after: Option<&str>,
    ) -> Result<(Vec<Template>, Option<String>), Error> {
        let (data, next) = self
            .page(
                waba,
                "/message_templates",
                "id,name,language,category,status,components,rejected_reason",
                after,
            )
            .await?;
        Ok((data.iter().map(template).collect::<Result<_, _>>()?, next))
    }

    pub async fn create_template(
        &self,
        waba: &str,
        payload: &Value,
    ) -> Result<(String, String), Error> {
        let response = self
            .request(
                self.http
                    .post(self.endpoint(waba, "/message_templates")?)
                    .json(payload),
                true,
            )
            .await?;
        let id = field(&response, "id").map_err(|_| Error::UncertainDelivery)?;
        if !valid_id(id) {
            return Err(Error::UncertainDelivery);
        }
        Ok((
            id.to_owned(),
            field(&response, "status")
                .map_err(|_| Error::UncertainDelivery)?
                .to_owned(),
        ))
    }
}
