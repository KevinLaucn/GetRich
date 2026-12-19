use reqwest::redirect::Policy;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;
use url::{Host, Url};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutboundUrlError {
    InvalidUrl(&'static str),
    ForbiddenTarget(&'static str),
    DnsResolutionFailed,
}

impl OutboundUrlError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidUrl(_) => "invalid_url",
            Self::ForbiddenTarget(_) => "forbidden_outbound_target",
            Self::DnsResolutionFailed => "dns_resolution_failed",
        }
    }

    pub fn message(&self) -> &'static str {
        match self {
            Self::InvalidUrl(msg) | Self::ForbiddenTarget(msg) => msg,
            Self::DnsResolutionFailed => "无法解析目标服务域名。",
        }
    }
}

pub fn is_safe_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_safe_ipv4(v4),
        IpAddr::V6(v6) => is_safe_ipv6(v6),
    }
}

fn is_safe_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    if ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
    {
        return false;
    }
    // 100.64.0.0/10 (Carrier-Grade NAT / shared address space)
    if octets[0] == 100 && (64..=127).contains(&octets[1]) {
        return false;
    }
    // 0.0.0.0/8 ("this" network)
    if octets[0] == 0 {
        return false;
    }
    // 192.0.0.0/24 (IETF protocol assignments)
    if octets[0] == 192 && octets[1] == 0 && octets[2] == 0 {
        return false;
    }
    // 198.18.0.0/15 (benchmarking)
    if octets[0] == 198 && (octets[1] == 18 || octets[1] == 19) {
        return false;
    }
    // 240.0.0.0/4 (reserved)
    if octets[0] >= 240 {
        return false;
    }
    true
}

fn is_safe_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_safe_ipv4(mapped);
    }
    if ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_unique_local()
        || ip.is_unicast_link_local()
    {
        return false;
    }
    // 2001:db8::/32 documentation
    let segs = ip.segments();
    if segs[0] == 0x2001 && segs[1] == 0x0db8 {
        return false;
    }
    true
}

pub fn normalize_strict_https_origin(raw: &str) -> Result<(String, String), OutboundUrlError> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed =
        Url::parse(trimmed).map_err(|_| OutboundUrlError::InvalidUrl("服务地址格式无效。"))?;

    if parsed.scheme() != "https" {
        return Err(OutboundUrlError::InvalidUrl("仅允许使用 HTTPS 服务地址。"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(OutboundUrlError::InvalidUrl("服务地址不得包含认证凭据。"));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(OutboundUrlError::InvalidUrl(
            "服务地址不得包含查询参数或锚点。",
        ));
    }
    if parsed.path() != "" && parsed.path() != "/" {
        return Err(OutboundUrlError::InvalidUrl(
            "请填写服务根域名（例如 https://shop.example.com），不要附加路径。",
        ));
    }
    if let Some(port) = parsed.port()
        && port != 443
    {
        return Err(OutboundUrlError::InvalidUrl(
            "仅允许标准 HTTPS 端口 (443)。",
        ));
    }

    let host_str = match parsed.host() {
        Some(Host::Domain(domain)) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if lower.is_empty()
                || lower == "localhost"
                || lower.ends_with(".localhost")
                || lower.ends_with(".local")
                || lower.ends_with(".internal")
                || lower.ends_with(".arpa")
            {
                return Err(OutboundUrlError::ForbiddenTarget(
                    "禁止访问本地或内网域名。",
                ));
            }
            lower
        }
        Some(Host::Ipv4(ip)) => {
            if !is_safe_ipv4(ip) {
                return Err(OutboundUrlError::ForbiddenTarget(
                    "禁止访问回环、私网或保留 IP 地址。",
                ));
            }
            return Err(OutboundUrlError::InvalidUrl(
                "请使用 HTTPS 域名，不支持直接使用 IP 地址。",
            ));
        }
        Some(Host::Ipv6(ip)) => {
            if !is_safe_ipv6(ip) {
                return Err(OutboundUrlError::ForbiddenTarget(
                    "禁止访问回环、私网或保留 IP 地址。",
                ));
            }
            return Err(OutboundUrlError::InvalidUrl(
                "请使用 HTTPS 域名，不支持直接使用 IP 地址。",
            ));
        }
        None => return Err(OutboundUrlError::InvalidUrl("服务地址缺少主机名。")),
    };

    Ok((format!("https://{host_str}"), host_str))
}

/// Validates a user-supplied HTTPS origin, resolves DNS once, checks every resolved IP
/// against private/loopback/link-local/metadata ranges, and returns a pinned `reqwest::Client`
/// bound to the verified socket address (preventing DNS rebinding / TOCTOU) with redirects disabled.
pub async fn resolve_pinned_https_client(
    raw_origin: &str,
    timeout: Duration,
) -> Result<(String, reqwest::Client), OutboundUrlError> {
    let (normalized_origin, host) = normalize_strict_https_origin(raw_origin)?;
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 443))
        .await
        .map_err(|_| OutboundUrlError::DnsResolutionFailed)?
        .collect();

    if addrs.is_empty() {
        return Err(OutboundUrlError::DnsResolutionFailed);
    }
    for addr in &addrs {
        if !is_safe_public_ip(addr.ip()) {
            return Err(OutboundUrlError::ForbiddenTarget(
                "目标域名解析到了受限的内网、回环或保留地址。",
            ));
        }
    }

    let client = reqwest::Client::builder()
        .timeout(timeout)
        .redirect(Policy::none())
        .resolve(&host, addrs[0])
        .build()
        .map_err(|_| OutboundUrlError::DnsResolutionFailed)?;

    Ok((normalized_origin, client))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_https_and_private_targets() {
        assert!(normalize_strict_https_origin("http://example.com").is_err());
        assert!(normalize_strict_https_origin("https://localhost").is_err());
        assert!(normalize_strict_https_origin("https://127.0.0.1").is_err());
        assert!(normalize_strict_https_origin("https://169.254.169.254").is_err());
        assert!(normalize_strict_https_origin("https://10.0.0.1").is_err());
        assert!(normalize_strict_https_origin("https://metadata.google.internal").is_err());
        assert!(normalize_strict_https_origin("https://user:pass@example.com").is_err());
        assert!(normalize_strict_https_origin("https://example.com:8443").is_err());
        assert!(normalize_strict_https_origin("https://example.com/admin").is_err());
        assert_eq!(
            normalize_strict_https_origin("https://Shop.Example.COM/")
                .unwrap()
                .0,
            "https://shop.example.com"
        );
    }

    #[test]
    fn safe_ip_checks_block_private_ranges() {
        assert!(!is_safe_public_ip("127.0.0.1".parse().unwrap()));
        assert!(!is_safe_public_ip("10.0.0.5".parse().unwrap()));
        assert!(!is_safe_public_ip("172.16.0.1".parse().unwrap()));
        assert!(!is_safe_public_ip("192.168.1.1".parse().unwrap()));
        assert!(!is_safe_public_ip("169.254.169.254".parse().unwrap()));
        assert!(!is_safe_public_ip("100.64.0.1".parse().unwrap()));
        assert!(!is_safe_public_ip("::1".parse().unwrap()));
        assert!(!is_safe_public_ip("fe80::1".parse().unwrap()));
        assert!(!is_safe_public_ip("fc00::1".parse().unwrap()));
        assert!(!is_safe_public_ip("::ffff:127.0.0.1".parse().unwrap()));
        assert!(is_safe_public_ip("93.184.216.34".parse().unwrap()));
    }
}
