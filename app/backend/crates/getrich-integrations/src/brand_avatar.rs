//! DNS-published domain illustrations. These are NOT verified BIMI badges:
//! the address alone cannot establish DMARC alignment or validate a mark.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use hickory_resolver::{Resolver, proto::rr::RData};
use resvg::{tiny_skia, usvg};
use std::time::Duration;
use url::{Host, Url};

const SVG_MAX_BYTES: usize = 32 * 1024;
const PNG_MAX_BYTES: usize = 64 * 1024;
const LOGO_SIZE: u32 = 96;
const TOTAL_TIMEOUT: Duration = Duration::from_secs(8);

// Return the public domain and its registrable root, never the local part.
pub fn brand_domain(email: &str) -> Option<String> {
    let (_, domain) = email.rsplit_once('@')?;
    let Host::Domain(domain) = Host::parse(domain).ok()? else {
        return None;
    };
    let domain = domain.trim_end_matches('.').to_ascii_lowercase();
    if domain.len() > 230
        || domain.split('.').any(|part| {
            part.is_empty()
                || part.len() > 63
                || part.starts_with('-')
                || part.ends_with('-')
                || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return None;
    }
    let registrable = psl::domain(domain.as_bytes())?;
    let root = std::str::from_utf8(registrable.as_bytes()).ok()?;
    // Skip private/nonpublic namespaces, including documentation fixtures.
    if !registrable.suffix().is_known()
        || matches!(root, "example.com" | "example.net" | "example.org")
        || domain.ends_with(".localhost")
        || domain.ends_with(".local")
        || domain.ends_with(".internal")
        || domain.ends_with(".arpa")
    {
        return None;
    }
    Some(domain)
}

#[derive(Debug, PartialEq, Eq)]
enum Assertion<'a> {
    Absent,
    Declined,
    Logo(&'a str),
    Invalid,
}

fn assertion(records: &[String]) -> Assertion<'_> {
    let mut candidates = records.iter().filter_map(|record| {
        let mut fields = record.split(';').map(str::trim);
        fields
            .next()?
            .eq_ignore_ascii_case("v=BIMI1")
            .then_some(fields)
    });
    let Some(fields) = candidates.next() else {
        return Assertion::Absent;
    };
    if candidates.next().is_some() {
        return Assertion::Invalid;
    }
    let mut logo = None;
    for field in fields {
        if let Some((tag, value)) = field.split_once('=')
            && tag.trim().eq_ignore_ascii_case("l")
        {
            if logo.is_some() {
                return Assertion::Invalid;
            }
            logo = Some(value.trim());
        }
    }
    match logo {
        Some("") => Assertion::Declined,
        Some(url) => Assertion::Logo(url),
        None => Assertion::Invalid,
    }
}

// System DNS keeps email addresses out of external avatar-provider APIs.
// Absolute query names prevent the operating system's search suffix expansion.
async fn records(name: &str) -> Result<Vec<String>, ()> {
    static DNS: tokio::sync::OnceCell<hickory_resolver::TokioResolver> =
        tokio::sync::OnceCell::const_new();
    let resolver = DNS
        .get_or_try_init(|| async { Resolver::builder_tokio()?.build() })
        .await
        .map_err(|_| ())?;
    match resolver.txt_lookup(format!("default._bimi.{name}.")).await {
        Ok(lookup) => Ok(lookup
            .answers()
            .iter()
            .filter_map(|record| {
                let RData::TXT(txt) = &record.data else {
                    return None;
                };
                let bytes: Vec<u8> = txt
                    .txt_data
                    .iter()
                    .flat_map(|part| part.iter().copied())
                    .collect();
                String::from_utf8(bytes).ok()
            })
            .collect()),
        Err(error) if error.is_no_records_found() || error.is_nx_domain() => Ok(Vec::new()),
        Err(_) => Err(()),
    }
}

fn checked_logo_url(raw: &str) -> Option<Url> {
    if raw.len() > 2048 {
        return None;
    }
    let mut url = Url::parse(raw).ok()?;
    if url.fragment().is_some() || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if url.scheme() != "https" {
        return None;
    }
    let (_, host) =
        crate::outbound::normalize_strict_https_origin(&url.origin().ascii_serialization()).ok()?;
    // Use exactly the host that the pinned client validates, including when
    // an input URL used a trailing DNS dot.
    url.set_host(Some(&host)).ok()?;
    Some(url)
}

async fn fetch_logo(raw: &str, limit: usize) -> Option<Vec<u8>> {
    let mut url = checked_logo_url(raw)?;
    for redirect in 0..=2 {
        let (_, client) = crate::outbound::resolve_pinned_https_client(
            &url.origin().ascii_serialization(),
            Duration::from_secs(4),
        )
        .await
        .ok()?;
        let mut response = client
            .get(url.clone())
            .header("Accept", "image/svg+xml,image/png")
            .send()
            .await
            .ok()?;
        if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            if redirect == 2 {
                return None;
            }
            let next = url
                .join(response.headers().get("location")?.to_str().ok()?)
                .ok()?;
            url = checked_logo_url(next.as_str())?;
            continue;
        }
        if response.status() != reqwest::StatusCode::OK
            || response
                .content_length()
                .is_some_and(|size| size > limit as u64)
        {
            return None;
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len().saturating_add(chunk.len()) > limit {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        return Some(bytes);
    }
    None
}

fn rasterize(svg: &[u8]) -> Option<String> {
    if svg.len() > SVG_MAX_BYTES {
        return None;
    }
    let text = std::str::from_utf8(svg).ok()?;
    // Parse once with DTD disabled. Reject active/complex elements, embedded
    // resources and hrefs even when the renderer would ignore them.
    let doc = usvg::roxmltree::Document::parse(text).ok()?;
    let root = doc.root_element();
    if root.tag_name().name() != "svg"
        || root.tag_name().namespace() != Some("http://www.w3.org/2000/svg")
    {
        return None;
    }
    for node in doc.descendants() {
        if node.is_pi() {
            return None;
        }
        if !node.is_element() {
            continue;
        }
        if node.tag_name().namespace() != root.tag_name().namespace()
            || !matches!(
                node.tag_name().name(),
                "svg"
                    | "title"
                    | "desc"
                    | "g"
                    | "defs"
                    | "path"
                    | "rect"
                    | "circle"
                    | "ellipse"
                    | "polygon"
                    | "polyline"
                    | "line"
                    | "linearGradient"
                    | "radialGradient"
                    | "stop"
            )
            || node.ancestors().count() > 32
        {
            return None;
        }
        for attr in node.attributes() {
            let name = attr.name().to_ascii_lowercase();
            // Local paint references are okay; all external/image resolution
            // is disabled independently. Do not allow refs that expand trees.
            if name == "href" || name == "src" || name.starts_with("on") {
                return None;
            }
            if attr.value().contains("url(") && !attr.value().contains("url(#") {
                return None;
            }
        }
    }
    let resolvers = usvg::Resolvers {
        image_href: usvg::ImageHrefResolver {
            resolve_data: Box::new(|_, _, _, _| None),
            resolve_string: Box::new(|_, _, _| None),
        },
    };
    let tree = usvg::Tree::from_xmltree(&doc, &usvg::Options::default(), &resolvers).ok()?;
    let size = tree.size();
    if !size.width().is_finite()
        || !size.height().is_finite()
        || !(1.0..=65536.0).contains(&size.width())
        || !(1.0..=65536.0).contains(&size.height())
        || (size.width() / size.height() - 1.0).abs() > 0.01
    {
        return None;
    }
    let mut pixmap = tiny_skia::Pixmap::new(LOGO_SIZE, LOGO_SIZE)?;
    let scale = LOGO_SIZE as f32 / size.width();
    resvg::render(
        &tree,
        tiny_skia::Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );
    if !pixmap
        .data()
        .as_chunks::<4>()
        .0
        .iter()
        .any(|pixel| pixel[3] != 0)
    {
        return None;
    }
    encode_data_url(&pixmap.encode_png().ok()?)
}

fn png_data_url(bytes: &[u8]) -> Option<String> {
    if bytes.len() > PNG_MAX_BYTES
        || bytes.len() < 24
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.get(12..16)? != b"IHDR"
    {
        return None;
    }
    let width = u32::from_be_bytes(bytes.get(16..20)?.try_into().ok()?);
    let height = u32::from_be_bytes(bytes.get(20..24)?.try_into().ok()?);
    if !(1..=LOGO_SIZE).contains(&width) || !(1..=LOGO_SIZE).contains(&height) {
        return None;
    }
    // Decode and reencode raster fallback to strip any metadata and ensure
    // the dimensions and pixel data are actually valid.
    let pixmap = tiny_skia::Pixmap::decode_png(bytes).ok()?;
    let png = pixmap.encode_png().ok()?;
    encode_data_url(&png)
}

fn encode_data_url(png: &[u8]) -> Option<String> {
    (png.len() <= PNG_MAX_BYTES).then(|| format!("data:image/png;base64,{}", STANDARD.encode(png)))
}

// Missing/invalid assertions and unreachable logos are a cosmetic miss; the
// existing negative avatar TTL limits repeated attempts. No mailbox tokens
// or personal addresses ever enter the DNS/HTTPS request.
pub async fn lookup_brand_logo(domain: &str) -> Option<String> {
    tokio::time::timeout(TOTAL_TIMEOUT, async {
        let root = psl::domain_str(domain)?;
        for candidate in [Some(domain), (domain != root).then_some(root)]
            .into_iter()
            .flatten()
        {
            let txt = records(candidate).await.ok()?;
            match assertion(&txt) {
                Assertion::Logo(url) => {
                    let bytes = fetch_logo(url, SVG_MAX_BYTES).await?;
                    return tokio::task::spawn_blocking(move || rasterize(&bytes))
                        .await
                        .ok()
                        .flatten();
                }
                // Google's previously supported public icon is a distinct
                // illustration, not a BIMI assertion. Its current public DNS
                // deliberately publishes an empty l=, so preserve that
                // historical fallback only for the explicitly mapped brand.
                Assertion::Declined if root == "google.com" => break,
                Assertion::Declined | Assertion::Invalid => return None,
                Assertion::Absent => {}
            }
        }
        // Keep the previous explicit Google brand illustration, not a generic
        // logo provider or a lookup on arbitrary email addresses.
        if root == "google.com" {
            let bytes = fetch_logo(
                "https://www.gstatic.com/images/branding/product/1x/googleg_48dp.png",
                PNG_MAX_BYTES,
            )
            .await?;
            return png_data_url(&bytes);
        }
        None
    })
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_domain_scope_and_assertions() {
        assert_eq!(
            brand_domain("someone@news.example.co.uk").as_deref(),
            Some("news.example.co.uk")
        );
        assert_eq!(psl::domain_str("news.example.co.uk"), Some("example.co.uk"));
        assert_eq!(
            psl::domain_str("mail.customer.github.io"),
            Some("customer.github.io")
        );
        for email in [
            "x@localhost",
            "x@foo.internal",
            "x@127.0.0.1",
            "x@example.com",
            "x@bad.test",
            "x@-bad.com",
        ] {
            assert_eq!(brand_domain(email), None, "{email}");
        }
        let records = vec![
            "other=txt".into(),
            "v=BIMI1; l=https://brand.co.uk/logo.svg; a=".into(),
        ];
        assert_eq!(
            assertion(&records),
            Assertion::Logo("https://brand.co.uk/logo.svg")
        );
        assert_eq!(assertion(&["v=BIMI1; l=".into()]), Assertion::Declined);
        assert_eq!(
            assertion(&["v=BIMI1; l=https://a.com; l=https://b.com".into()]),
            Assertion::Invalid
        );
        assert_eq!(
            assertion(&[records[1].clone(), records[1].clone()]),
            Assertion::Invalid
        );
        assert_eq!(assertion(&["placeholder".into()]), Assertion::Absent);
    }
    #[test]
    fn rejects_unsafe_urls_and_renders_only_static_png() {
        for url in [
            "http://brand.co.uk/logo.svg",
            "https://127.0.0.1/a",
            "https://metadata.google.internal/a",
            "https://person:pass@brand.co.uk/a",
            "https://brand.co.uk:8443/a",
        ] {
            assert!(checked_logo_url(url).is_none(), "{url}");
        }
        assert!(checked_logo_url("https://brand.co.uk/logo.svg").is_some());
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><title>Brand</title><rect width="96" height="96" fill="#123456"/></svg>"##;
        let url = rasterize(svg.as_bytes()).unwrap();
        let png = STANDARD
            .decode(url.strip_prefix("data:image/png;base64,").unwrap())
            .unwrap();
        assert_eq!(
            (
                tiny_skia::Pixmap::decode_png(&png).unwrap().width(),
                tiny_skia::Pixmap::decode_png(&png).unwrap().height()
            ),
            (96, 96)
        );
        for payload in [
            r#"<image href="file:///etc/passwd"/>"#,
            r#"<script>alert(1)</script>"#,
            r#"<rect onload="alert(1)"/>"#,
            r##"<use href="#recursion"/>"##,
            r#"<filter/>"#,
            r#"<foreignObject/>"#,
        ] {
            let bad = format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">{payload}</svg>"#
            );
            assert!(rasterize(bad.as_bytes()).is_none(), "{payload}");
        }
        assert!(
            rasterize(b"<!DOCTYPE svg [<!ENTITY x SYSTEM 'file:///etc/passwd'>]><svg/>").is_none()
        );
        assert!(rasterize(&vec![b'a'; SVG_MAX_BYTES + 1]).is_none());
    }
    #[tokio::test]
    #[ignore = "optional public-domain smoke; DNS and logo records can change"]
    async fn public_brand_logos_smoke() {
        for domain in ["paypal.com", "google.com"] {
            let logo = lookup_brand_logo(domain)
                .await
                .unwrap_or_else(|| panic!("no public logo for {domain}"));
            let bytes = STANDARD
                .decode(logo.strip_prefix("data:image/png;base64,").unwrap())
                .unwrap();
            let image = tiny_skia::Pixmap::decode_png(&bytes).unwrap();
            assert!((1..=LOGO_SIZE).contains(&image.width()));
            assert!((1..=LOGO_SIZE).contains(&image.height()));
            println!("{domain}: {}x{} PNG", image.width(), image.height());
        }
    }
}
