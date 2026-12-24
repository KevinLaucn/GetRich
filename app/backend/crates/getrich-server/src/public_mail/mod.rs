//! Public mail routes with their own host and database role boundaries.
pub mod gmail_pubsub;
pub mod pixel;

use axum::http::{HeaderMap, header};

fn host_allowed(headers: &HeaderMap, allowed: Option<&[String]>) -> bool {
    let Some(allowed) = allowed else {
        // Only the legacy standalone listeners rely on the external proxy's host guard.
        return true;
    };
    let mut hosts = headers.get_all(header::HOST).iter();
    hosts
        .next()
        .and_then(|host| host.to_str().ok())
        .is_some_and(|host| hosts.next().is_none() && allowed.iter().any(|entry| entry == host))
}
