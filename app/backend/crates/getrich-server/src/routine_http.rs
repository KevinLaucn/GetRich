//! One HTTPS delivery per action. Once transport begins, failures are never
//! proof that the remote side did not already apply the action.
use std::time::Duration;

use getrich_core::routines::{ActionError, ActionRequest, RoutineAction};
use getrich_integrations::outbound::resolve_pinned_https_client_once;
use reqwest::{Client, Method, header::CONTENT_TYPE};
use serde_json::{Value, json};
use tokio::time::{Instant, timeout_at};
use url::{Position, Url};
use uuid::Uuid;

const LIMIT: Duration = Duration::from_secs(8);
const MAX_RESPONSE: usize = 32 * 1024;

fn rejected(reason: &str) -> ActionError {
    ActionError::Rejected(reason.into())
}

fn uncertain(reason: &str) -> ActionError {
    ActionError::Uncertain(reason.into())
}

fn target(raw: &str) -> Result<Url, ActionError> {
    let invalid = || rejected("请使用不含凭据和锚点的 HTTPS 公网域名");
    let url = Url::parse(raw).map_err(|_| invalid())?;
    let host = url.domain().ok_or_else(invalid)?;
    // The DNS override and the final request must use exactly the same host.
    // In particular, do not allow a trailing dot normalized away by the resolver.
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !host.contains('.')
        || host.split('.').any(str::is_empty)
        || raw.contains('\\')
        || raw.chars().any(char::is_control)
    {
        return Err(invalid());
    }
    Ok(url)
}

pub(crate) async fn send(request: &ActionRequest) -> Result<Value, ActionError> {
    let deadline = Instant::now() + LIMIT;
    let RoutineAction::Http { method, url, body } = &request.action else {
        return Err(rejected("请求类型无效"));
    };
    let method = match method.as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        _ => return Err(rejected("不支持该请求方法")),
    };
    let url = target(url)?;
    let origin = &url[..Position::BeforePath];
    let (pinned, client) = timeout_at(deadline, resolve_pinned_https_client_once(origin, LIMIT))
        .await
        .map_err(|_| rejected("域名解析超时"))?
        .map_err(|error| rejected(error.message()))?;
    if pinned != origin {
        return Err(rejected("目标域名不一致"));
    }
    transport(
        &client,
        method,
        url,
        body.as_ref(),
        request.step_id,
        deadline,
    )
    .await
}

async fn transport(
    client: &Client,
    method: Method,
    url: Url,
    body: Option<&Value>,
    step_id: Uuid,
    deadline: Instant,
) -> Result<Value, ActionError> {
    let mut builder = client
        .request(method, url)
        .header("Idempotency-Key", step_id.to_string());
    if let Some(body) = body {
        builder = builder.json(body);
    }
    let request = builder.build().map_err(|_| rejected("请求参数无效"))?;
    if Instant::now() >= deadline {
        return Err(rejected("准备请求超时"));
    }
    timeout_at(deadline, async {
        let mut response = client
            .execute(request)
            .await
            .map_err(|_| uncertain("无法确认请求是否送达"))?;
        let status = response.status();
        if !status.is_success() {
            return Err(uncertain(&format!(
                "服务返回 HTTP {}，请核对执行结果",
                status.as_u16()
            )));
        }
        let too_large = || uncertain("响应超过 32 KiB，请核对执行结果");
        if response
            .content_length()
            .is_some_and(|n| n > MAX_RESPONSE as u64)
        {
            return Err(too_large());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| uncertain("响应未接收完整"))?
        {
            if chunk.len() > MAX_RESPONSE - bytes.len() {
                return Err(too_large());
            }
            bytes.extend_from_slice(&chunk);
        }
        let kind = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|h| h.to_str().ok());
        let body = decode(kind, bytes)?;
        Ok(json!({"status": status.as_u16(), "body": body}))
    })
    .await
    .map_err(|_| uncertain("请求超时，请核对执行结果"))?
}

fn decode(content_type: Option<&str>, bytes: Vec<u8>) -> Result<Value, ActionError> {
    if bytes.is_empty() {
        return Ok(Value::Null);
    }
    let invalid = || uncertain("响应无法保存，请核对执行结果");
    let json = content_type.is_some_and(|kind| {
        let media = kind
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        media == "application/json" || media.ends_with("+json")
    });
    let body = if json {
        serde_json::from_slice(&bytes).map_err(|_| invalid())?
    } else {
        Value::String(String::from_utf8(bytes).map_err(|_| invalid())?)
    };
    if !crate::routine_script::valid_output(&body, 0) {
        return Err(invalid());
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Json, Router,
        body::Body,
        http::HeaderMap,
        response::Redirect,
        routing::{get, post},
    };
    use std::convert::Infallible;

    #[test]
    fn url_and_body_validation_is_local() {
        for raw in [
            "http://shop.example.com",
            "https://localhost",
            "https://127.0.0.1/",
            "https://[::1]/",
            "https://shop.example.com./",
            "https://shop.example.com:8043/",
            "https://user:pass@shop.example.com",
            "https://shop.example.com/#anchor",
        ] {
            assert!(matches!(target(raw), Err(ActionError::Rejected(_))));
        }
        let Ok(url) = target("https://shop.example.com//lookup?value=1") else {
            panic!("valid domain and path")
        };
        assert_eq!(&url[..Position::BeforePath], "https://shop.example.com");
        assert_eq!(url.path(), "//lookup");
        assert_eq!(url.query(), Some("value=1"));
        assert!(decode(None, vec![0xff]).is_err());
        assert!(decode(None, vec![0]).is_err());
        for raw in [
            r#"{"invalid":"\u0000"}"#.to_owned(),
            r#"{"\u0000":"invalid"}"#.to_owned(),
            format!("{}1{}", "[".repeat(33), "]".repeat(33)),
            "{".into(),
        ] {
            assert!(matches!(
                decode(Some("application/json; charset=utf-8"), raw.into_bytes()),
                Err(ActionError::Uncertain(_))
            ));
        }
    }

    #[tokio::test]
    async fn transport_sends_once_and_bounds_chunked_responses() {
        let step_id = Uuid::new_v4();
        let app = Router::new()
            .route(
                "/submit",
                post(
                    move |headers: HeaderMap, Json(body): Json<Value>| async move {
                        assert_eq!(
                            headers["idempotency-key"].to_str().unwrap(),
                            step_id.to_string()
                        );
                        assert!(
                            !headers.contains_key("authorization")
                                && !headers.contains_key("cookie")
                        );
                        Json(body)
                    },
                ),
            )
            .route("/text", get(|| async { "已接收" }))
            .route(
                "/incomplete",
                get(|| async {
                    Body::from_stream(futures::stream::pending::<Result<Vec<u8>, Infallible>>())
                }),
            )
            .route("/redirect", get(|| async { Redirect::temporary("/text") }))
            .route(
                "/too-large",
                get(|| async {
                    Body::from_stream(futures::stream::iter([
                        Ok::<_, Infallible>(vec![b'a'; MAX_RESPONSE]),
                        Ok(vec![b'b']),
                    ]))
                }),
            )
            .route(
                "/failed",
                get(|| async { (reqwest::StatusCode::BAD_REQUEST, "private text") }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        // Only the private transport function receives test URLs and a loopback client.
        let client = getrich_integrations::http_client_builder()
            .no_proxy()
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let url = |path: &str| Url::parse(&format!("{base}/{path}")).unwrap();
        let deadline = Instant::now() + LIMIT;
        let body = json!({"ref": 123});
        let sent = transport(
            &client,
            Method::POST,
            url("submit"),
            Some(&body),
            step_id,
            deadline,
        )
        .await;
        assert_eq!(sent.ok(), Some(json!({"status":200, "body":body})));
        let get = |path: &str| transport(&client, Method::GET, url(path), None, step_id, deadline);
        assert_eq!(
            get("text").await.ok(),
            Some(json!({"status":200, "body":"已接收"}))
        );
        for path in ["redirect", "too-large", "failed"] {
            let Err(ActionError::Uncertain(reason)) = get(path).await else {
                panic!("unexpected success or safe retry for {path}")
            };
            assert!(!reason.contains("private text"));
        }
        let expired = transport(
            &client,
            Method::GET,
            url("text"),
            None,
            step_id,
            Instant::now(),
        )
        .await;
        assert!(matches!(expired, Err(ActionError::Rejected(_))));
        let timeout = transport(
            &client,
            Method::GET,
            url("incomplete"),
            None,
            step_id,
            Instant::now() + Duration::from_millis(100),
        )
        .await;
        assert!(matches!(timeout, Err(ActionError::Uncertain(_))));
        server.abort();
    }
}
