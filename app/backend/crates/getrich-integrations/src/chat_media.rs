//! Recognize actual bytes before creating a durable asset. Only raster images
//! are decoded inline. Documents are always downloaded as octet streams.
use getrich_core::chat::{ChatAttachmentMeta, ChatChannel, ChatProviderKind, MediaUrl};
use image::{ImageFormat, ImageReader, Limits};
use serde_json::Value;
use std::io::Cursor;

pub fn kind(mime: &str) -> &'static str {
    match mime.split('/').next() {
        Some("image") => "image",
        Some("audio") => "audio",
        Some("video") => "video",
        _ => "file",
    }
}

pub fn safe_name(raw: &str) -> String {
    let name: String = raw.rsplit(['/', '\\']).next().unwrap_or_default().trim().chars()
        .filter(|c| !c.is_control() && !matches!(c, ':'|'*'|'?'|'"'|'<'|'>'|'|'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        .take(140).collect();
    if name.trim_matches([' ', '.']).is_empty() {
        "附件".into()
    } else {
        name
    }
}

pub struct Inspected {
    pub mime: &'static str,
    pub extension: &'static str,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

pub fn inspect(data: &[u8]) -> Option<Inspected> {
    if data.is_empty() || data.len() > getrich_core::chat::capabilities::CHAT_FILE_BYTES {
        return None;
    }
    let mut width = None;
    let mut height = None;
    let (mime, extension) = if let Ok(format) = image::guess_format(data) {
        let kind = match format {
            ImageFormat::Jpeg => ("image/jpeg", "jpg"),
            ImageFormat::Png => ("image/png", "png"),
            ImageFormat::WebP => ("image/webp", "webp"),
            _ => return None,
        };
        let mut reader = ImageReader::with_format(Cursor::new(data), format);
        let mut limits = Limits::default();
        limits.max_image_width = Some(8192);
        limits.max_image_height = Some(8192);
        limits.max_alloc = Some(64 * 1024 * 1024);
        reader.limits(limits);
        let decoded = reader.decode().ok()?;
        width = Some(decoded.width());
        height = Some(decoded.height());
        kind
    } else if data.get(4..8) == Some(b"ftyp") && data.len() >= 24 {
        let size = u32::from_be_bytes(data[..4].try_into().ok()?) as usize;
        if size < 16
            || size > data.len()
            || !data.windows(4).any(|v| v == b"mdat")
            || !data.windows(4).any(|v| v == b"moov")
            || !data.windows(4).any(|v| v == b"hdlr")
        {
            return None;
        }
        match &data[8..12] {
            b"M4A " | b"M4B " if data.windows(4).any(|v| v == b"soun") => ("audio/mp4", "m4a"),
            b"isom" | b"iso2" | b"mp41" | b"mp42" | b"avc1" | b"iso5" | b"iso6" => {
                if data.windows(4).any(|v| v == b"vide") {
                    ("video/mp4", "mp4")
                } else if data.windows(4).any(|v| v == b"soun") {
                    ("audio/mp4", "m4a")
                } else {
                    return None;
                }
            }
            _ => return None,
        }
    } else if data.starts_with(b"RIFF")
        && data.get(8..12) == Some(b"WAVE")
        && data.len() > 44
        && data.windows(4).any(|v| v == b"fmt ")
        && data.windows(4).any(|v| v == b"data")
        && u32::from_le_bytes(data[4..8].try_into().ok()?) as usize == data.len() - 8
    {
        ("audio/wav", "wav")
    } else if data.starts_with(b"OggS") && data.windows(8).take(256).any(|v| v == b"OpusHead") {
        ("audio/ogg", "ogg")
    } else if data.len() > 64
        && (data.starts_with(b"ID3") || data[0] == 255 && data[1] & 0xe0 == 0xe0)
        && data
            .windows(3)
            .any(|v| v[0] == 255 && v[1] & 0xe6 == 0xe2 && v[2] & 0xf0 != 0xf0 && v[2] & 12 != 12)
    {
        ("audio/mpeg", "mp3")
    } else if data.starts_with(b"%PDF-")
        && data[data.len().saturating_sub(1024)..]
            .windows(5)
            .any(|v| v == b"%%EOF")
    {
        ("application/pdf", "pdf")
    } else if data.starts_with(b"PK\x03\x04") && data.windows(4).any(|v| v == b"PK\x05\x06") {
        ("application/zip", "zip")
    } else if !data.contains(&0)
        && std::str::from_utf8(data).is_ok_and(|s| {
            !s.trim_start_matches(['\u{feff}', ' ', '\n', '\r', '\t'])
                .starts_with('<')
                && !s
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\n' | '\t' | '\r'))
        })
    {
        ("text/plain", "txt")
    } else {
        return None;
    };
    Some(Inspected {
        mime,
        extension,
        width,
        height,
    })
}

pub fn allowed(channel: ChatChannel, file: &Inspected, bytes: usize) -> bool {
    if !channel.supports_media() {
        return false;
    }
    if channel == ChatChannel::Website {
        return true;
    }
    match file.mime {
        "image/jpeg" | "image/png" => bytes <= 5 * 1024 * 1024,
        "audio/mpeg" | "audio/mp4" | "video/mp4" => true,
        "audio/ogg" => channel == ChatChannel::Whatsapp,
        "application/pdf" | "text/plain" => channel != ChatChannel::Instagram,
        "application/zip" => channel == ChatChannel::Facebook,
        _ => false,
    }
}

/// Never forward bearer headers, follow redirects, or use an arbitrary URL
/// supplied by a chat participant. Only known provider CDN domains are read.
pub fn trusted_url(provider: ChatProviderKind, raw: &str) -> Option<reqwest::Url> {
    if raw.len() > 8192 {
        return None;
    }
    let url = reqwest::Url::parse(raw).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let host = url.host_str()?;
    let on = |domain: &str| {
        host == domain
            || host
                .strip_suffix(domain)
                .is_some_and(|prefix| prefix.ends_with('.'))
    };
    let meta = on("fbcdn.net")
        || on("cdninstagram.com")
        || matches!(
            host,
            "lookaside.fbsbx.com"
                | "lookaside.facebook.com"
                | "cdn.fbsbx.com"
                | "scontent.xx.fbcdn.net"
                | "lookaside.instagram.com"
        );
    match provider {
        ChatProviderKind::Meta if meta => Some(url),
        ChatProviderKind::Zernio
            if meta || on("zernio.com") || on("getlate.dev") || on("whatsapp.net") =>
        {
            Some(url)
        }
        _ => None,
    }
}

pub fn from_history(provider: ChatProviderKind, value: &Value) -> ChatAttachmentMeta {
    let raw = [
        "/image_data/url",
        "/video_data/url",
        "/audio_data/url",
        "/file_url",
        "/payload/url",
        "/url",
    ]
    .into_iter()
    .find_map(|path| value.pointer(path).and_then(Value::as_str));
    let source = raw
        .filter(|_| value["requiresExternalView"] != true)
        .and_then(|s| trusted_url(provider, s))
        .map(|url| MediaUrl(url.to_string()));
    let mime = value["mimeType"]
        .as_str()
        .or_else(|| value["mime_type"].as_str())
        .unwrap_or_else(|| {
            if value.get("image_data").is_some() || value["type"] == "image" {
                "image/jpeg"
            } else if value.get("video_data").is_some() || value["type"] == "video" {
                "video/mp4"
            } else if value.get("audio_data").is_some() || value["type"] == "audio" {
                "audio/mpeg"
            } else {
                "application/octet-stream"
            }
        });
    let mime = match mime {
        "image/jpeg" | "image/png" | "image/webp" | "video/mp4" | "audio/mpeg" | "audio/mp4"
        | "audio/wav" | "audio/ogg" | "application/pdf" | "text/plain" | "application/zip" => mime,
        _ => "application/octet-stream",
    };
    ChatAttachmentMeta {
        id: String::new(),
        filename: safe_name(value["name"].as_str().unwrap_or("附件")),
        media_type: mime.into(),
        byte_size: None,
        width: None,
        height: None,
        url: None,
        thumbnail_url: None,
        source,
        external_only: value["requiresExternalView"] == true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sending_respects_format_size_and_channel() {
        let mut raster = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(3, 4)
            .write_to(&mut raster, ImageFormat::Png)
            .unwrap();
        let png = inspect(raster.get_ref()).unwrap();
        assert_eq!((png.width, png.height), (Some(3), Some(4)));
        assert!(allowed(ChatChannel::Instagram, &png, 512));
        assert!(!allowed(ChatChannel::Wechat, &png, 512));
        assert!(!allowed(ChatChannel::Instagram, &png, 5 * 1024 * 1024 + 1));
        assert!(allowed(ChatChannel::Website, &png, 5 * 1024 * 1024 + 1));
        let mut audio = vec![0; 46];
        audio[..4].copy_from_slice(b"RIFF");
        audio[4..8].copy_from_slice(&38_u32.to_le_bytes());
        audio[8..16].copy_from_slice(b"WAVEfmt ");
        audio[16..36].copy_from_slice(&[
            16, 0, 0, 0, 1, 0, 1, 0, 64, 31, 0, 0, 128, 62, 0, 0, 2, 0, 16, 0,
        ]);
        audio[36..44].copy_from_slice(b"data\x02\0\0\0");
        let wav = inspect(&audio).unwrap();
        assert!(allowed(ChatChannel::Website, &wav, 44));
        assert!(!allowed(ChatChannel::Facebook, &wav, 44));
        assert_eq!(kind(wav.mime), "audio");
    }

    #[test]
    fn attachment_urls_are_private_and_scoped() {
        let meta = ChatProviderKind::Meta;
        let row = from_history(
            meta,
            &serde_json::json!({"image_data":{"url":"https://scontent.fbcdn.net/img?token=x"}}),
        );
        assert!(row.source.is_some());
        let restricted = from_history(
            ChatProviderKind::Zernio,
            &serde_json::json!({"type":"video","requiresExternalView":true,"url":"https://cdninstagram.com/video"}),
        );
        assert!(restricted.external_only && restricted.source.is_none());
        assert!(!serde_json::to_string(&row).unwrap().contains("token"));
        assert!(!format!("{row:?}").contains("token"));
        for bad in [
            "https://fbcdn.net.other.test/a",
            "https://notfbcdn.net/a",
            "https://127.0.0.1/test",
            "http://cdn.fbsbx.com/f",
        ] {
            assert!(trusted_url(meta, bad).is_none());
        }
    }

    #[test]
    fn media_rules_reject_active_content_and_invalid_rasters() {
        for bad in [&b"<svg/>"[..], b"<html>", b"\x89PNG\r\n\x1a\n", b"MZ\0\0"] {
            assert!(inspect(bad).is_none());
        }
        let pdf = inspect(b"%PDF-1.4\n%%EOF").unwrap();
        assert!(allowed(ChatChannel::Facebook, &pdf, 14));
        assert!(!allowed(ChatChannel::Instagram, &pdf, 14));
        assert_eq!(inspect(b"sample").unwrap().mime, "text/plain");
    }
}
