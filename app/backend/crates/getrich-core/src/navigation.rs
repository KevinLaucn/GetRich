use regex::Regex;
use std::sync::LazyLock;

pub const SIGN_IN_PATH: &str = "/sign-in";
pub const WORKSPACE_ROOT: &str = "/app";

pub const WORKSPACE_PATHS: &[&str] = &[
    "/app/home",
    "/app/quotes",
    "/app/mail",
    "/app/chat",
    "/app/contacts",
    "/app/tasks",
    "/app/settings",
];

static MAIL_THREAD_UUID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$").unwrap());
static SETTINGS_SUFFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/[a-z][a-z-]*$").unwrap());

pub fn is_mail_thread_id(id: &str) -> bool {
    MAIL_THREAD_UUID_RE.is_match(id)
}

pub fn mail_thread_path(id: &str) -> String {
    if is_mail_thread_id(id) {
        format!("{WORKSPACE_ROOT}/mail?thread={id}")
    } else {
        format!("{WORKSPACE_ROOT}/mail")
    }
}

pub fn mail_thread_id_from_path(path: &str) -> Option<&str> {
    let prefix = "/app/mail/";
    path.strip_prefix(prefix).filter(|id| is_mail_thread_id(id))
}

pub fn mail_thread_id_from_location<'a>(path: &'a str, search: &'a str) -> Option<&'a str> {
    if path != "/app/mail" {
        return mail_thread_id_from_path(path);
    }
    let query = search.strip_prefix('?').unwrap_or(search);
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == "thread"
            && is_mail_thread_id(v)
        {
            return Some(v);
        }
    }
    None
}

pub fn mail_detail_redirect(path: &str, search: &str) -> Option<String> {
    let clean_path = path.strip_suffix('/').unwrap_or(path);
    let thread = mail_thread_id_from_location(clean_path, search)?;
    let target = mail_thread_path(thread);
    let current = format!("{path}{search}");
    if current == target {
        None
    } else {
        Some(target)
    }
}

pub fn is_settings_subpath(path: &str) -> bool {
    if let Some(rest) = path.strip_prefix("/app/settings") {
        path.starts_with("/app/settings/") && SETTINGS_SUFFIX_RE.is_match(rest)
    } else {
        false
    }
}

pub fn workspace_redirect_path(path: &str) -> Option<String> {
    let clean = path.strip_suffix('/').unwrap_or(path);
    if clean != path
        && (clean == WORKSPACE_ROOT
            || WORKSPACE_PATHS.contains(&clean)
            || is_settings_subpath(clean)
            || mail_thread_id_from_path(clean).is_some())
    {
        return Some(clean.to_string());
    }
    if clean.starts_with("/app/") {
        return None;
    }
    let prefixed = format!("{WORKSPACE_ROOT}{clean}");
    if WORKSPACE_PATHS.contains(&prefixed.as_str()) || is_settings_subpath(&prefixed) {
        Some(prefixed)
    } else {
        None
    }
}

pub fn is_app_page_path(path: &str) -> bool {
    path == "/"
        || path == SIGN_IN_PATH
        || path == WORKSPACE_ROOT
        || WORKSPACE_PATHS.contains(&path)
        || mail_thread_id_from_path(path).is_some()
        || is_settings_subpath(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routing_rules_match_js_contract() {
        assert!(is_app_page_path("/"));
        assert!(is_app_page_path("/sign-in"));
        assert!(is_app_page_path("/app/mail"));
        assert!(is_app_page_path("/app/settings/account"));
        assert!(!is_app_page_path("/api/account/session"));
        assert!(!is_app_page_path("/assets/not-built.js"));
        assert_eq!(
            workspace_redirect_path("/mail"),
            Some("/app/mail".to_string())
        );
        assert_eq!(
            workspace_redirect_path("/app/settings/"),
            Some("/app/settings".to_string())
        );
        assert_eq!(
            mail_detail_redirect("/app/mail/12345678-1234-1234-1234-123456789abc", ""),
            Some("/app/mail?thread=12345678-1234-1234-1234-123456789abc".to_string())
        );
    }
}
