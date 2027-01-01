use super::client::{
    META_GRAPH_VERSION, MetaGraphErrorEnvelope, map_meta_error, read_classified_json,
    transport_failure,
};
use getrich_core::chat::ChatCoreError;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Token {
    #[serde(deserialize_with = "nonempty_token")]
    pub access_token: String,
    pub token_type: Option<String>,
    pub expires_in: Option<u64>,
}

fn nonempty_token<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let token = String::deserialize(d)?;
    if token.trim().is_empty() {
        return Err(serde::de::Error::custom("missing access token"));
    }
    Ok(token)
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Reply {
    Rejected(MetaGraphErrorEnvelope),
    Granted(Token),
}

pub(super) enum Exchange<'a> {
    FacebookCode {
        redirect_uri: &'a str,
        code: &'a str,
    },
    FacebookLongLived {
        short_token: &'a str,
    },
    InstagramBisu {
        code: &'a str,
    },
}

impl Exchange<'_> {
    pub(super) async fn run(
        self,
        http: &reqwest::Client,
        base: &str,
        app_id: &str,
        app_secret: &str,
    ) -> Result<Token, ChatCoreError> {
        let request = http
            .get(format!("{base}/{META_GRAPH_VERSION}/oauth/access_token"))
            .query(&[("client_id", app_id), ("client_secret", app_secret)]);
        let (channel, step, request) = match self {
            Self::FacebookCode { redirect_uri, code } => (
                "facebook",
                "code_exchange",
                request.query(&[("redirect_uri", redirect_uri), ("code", code)]),
            ),
            Self::FacebookLongLived { short_token } => (
                "facebook",
                "long_lived_exchange",
                request.query(&[
                    ("grant_type", "fb_exchange_token"),
                    ("fb_exchange_token", short_token),
                ]),
            ),
            // Instagram Unified Login step 5 differs from manual Facebook login.
            Self::InstagramBisu { code } => (
                "instagram",
                "bisu_exchange",
                request.query(&[("code", code)]),
            ),
        };

        let (status, category, detail) = match request.send().await {
            Err(error) => (None, transport_failure(error), None),
            Ok(response) => {
                let status = response.status();
                let http = Some(status.as_u16());
                match read_classified_json::<Reply>(response).await {
                    Ok(Reply::Granted(token)) if status.is_success() => return Ok(token),
                    Ok(Reply::Granted(_)) => (http, "unexpected_status", None),
                    Ok(Reply::Rejected(err)) => (http, "provider_error", Some(err.error)),
                    Err(reason) => (http, reason, None),
                }
            }
        };
        report_oauth_failure(channel, step, category, status, detail.as_ref());
        Err(match status {
            Some(http) if !(200..300).contains(&http) => map_meta_error(http, detail),
            _ => ChatCoreError::UpstreamUnavailable,
        })
    }
}

// Never format a raw request, response or reqwest error: the URL may contain secrets.
pub(crate) fn report_oauth_failure(
    channel: &'static str,
    step: &'static str,
    category: &'static str,
    status: Option<u16>,
    detail: Option<&super::client::MetaGraphErrorDetail>,
) {
    tracing::error!(
        channel,
        step,
        category,
        http_status = status,
        meta_code = detail.and_then(|e| e.code),
        meta_subcode = detail.and_then(|e| e.error_subcode),
        "Meta OAuth exchange failed"
    );
}
