//! Bounded contact photos. Providers retain authorization and host policies.
//! Image hosts never receive the provider's bearer token.
use image::{DynamicImage, ImageFormat, ImageReader, Limits, imageops::FilterType};
use std::{io::Cursor, time::Duration};

pub const AVATAR_MAX_BYTES: usize = 64 * 1024;
const DOWNLOAD_MAX_BYTES: usize = 512 * 1024;
const SIZE: u32 = 96;

fn reader(bytes: &[u8]) -> Option<ImageReader<Cursor<&[u8]>>> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    if !matches!(
        reader.format(),
        Some(ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP)
    ) {
        return None;
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(1024);
    limits.max_image_height = Some(1024);
    limits.max_alloc = Some(8 * 1024 * 1024);
    reader.limits(limits);
    Some(reader)
}

fn normalize(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.is_empty() || bytes.len() > DOWNLOAD_MAX_BYTES {
        return None;
    }
    let image = reader(bytes)?
        .decode()
        .ok()?
        .resize_to_fill(SIZE, SIZE, FilterType::Triangle);
    let mut output = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(image.to_rgba8())
        .write_to(&mut output, ImageFormat::WebP)
        .ok()?;
    let bytes = output.into_inner();
    (bytes.len() <= AVATAR_MAX_BYTES).then_some(bytes)
}

pub fn is_normalized_avatar(bytes: &[u8]) -> bool {
    if bytes.is_empty() || bytes.len() > AVATAR_MAX_BYTES {
        return false;
    }
    reader(bytes).is_some_and(|reader| {
        reader.format() == Some(ImageFormat::WebP)
            && reader.into_dimensions().ok() == Some((SIZE, SIZE))
    })
}

pub async fn download_google_avatar(raw: &str) -> Option<Vec<u8>> {
    download(raw, |value| {
        reqwest::Url::parse(&crate::gmail::sanitize_https_avatar_url(value)?).ok()
    })
    .await
}

/// A browser display URL is never sufficient authority for a server download.
pub(crate) fn display_url(raw: Option<String>) -> Option<String> {
    let trimmed = raw?.trim().to_owned();
    if trimmed.len() > 2048
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return None;
    }
    let url = reqwest::Url::parse(&trimmed).ok()?;
    (url.scheme() == "https"
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && !url
            .query_pairs()
            .any(|(k, _)| k.eq_ignore_ascii_case("access_token")))
    .then_some(trimmed)
}

pub(crate) async fn download(
    raw: &str,
    validate: fn(&str) -> Option<reqwest::Url>,
) -> Option<Vec<u8>> {
    let mut url = validate(raw)?;
    let bytes = tokio::time::timeout(Duration::from_secs(6), async {
        for redirects in 0..=2 {
            let (_, client) = crate::outbound::resolve_pinned_https_client(
                &url.origin().ascii_serialization(),
                Duration::from_secs(4),
            )
            .await
            .ok()?;
            let mut response = client
                .get(url.clone())
                .header("Accept", "image/png,image/jpeg,image/webp")
                .send()
                .await
                .ok()?;
            if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                if redirects == 2 {
                    return None;
                }
                let next = url
                    .join(response.headers().get("location")?.to_str().ok()?)
                    .ok()?;
                url = validate(next.as_str())?;
                continue;
            }
            if response.status() != reqwest::StatusCode::OK
                || response
                    .content_length()
                    .is_some_and(|n| n > DOWNLOAD_MAX_BYTES as u64)
            {
                return None;
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.ok()? {
                if bytes.len().saturating_add(chunk.len()) > DOWNLOAD_MAX_BYTES {
                    return None;
                }
                bytes.extend_from_slice(&chunk);
            }
            return Some(bytes);
        }
        None
    })
    .await
    .ok()??;
    tokio::task::spawn_blocking(move || normalize(&bytes))
        .await
        .ok()?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_normalizes_rasters_without_accepting_svg_or_large_images() {
        let image = DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            150,
            80,
            image::Rgba([120, 30, 200, 255]),
        ));
        let mut png = Cursor::new(Vec::new());
        image.write_to(&mut png, ImageFormat::Png).unwrap();
        let result = normalize(png.get_ref()).unwrap();
        assert!(is_normalized_avatar(&result));
        assert!(!is_normalized_avatar(png.get_ref()));
        assert!(normalize(b"<svg xmlns='http://www.w3.org/2000/svg'/>").is_none());
        assert!(normalize(&vec![0; DOWNLOAD_MAX_BYTES + 1]).is_none());
        let large = DynamicImage::new_rgb8(1025, 10);
        let mut png = Cursor::new(Vec::new());
        large.write_to(&mut png, ImageFormat::Png).unwrap();
        assert!(normalize(png.get_ref()).is_none());
    }
}
