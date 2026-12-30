use std::io::{Cursor, Read, Write};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use image::{DynamicImage, ImageFormat, ImageReader, Limits};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Semaphore, SemaphorePermit};

use crate::mail_asset_reader::MailAssetReadError;

pub const MAX_SOURCE_BYTES: usize = 8 * 1024 * 1024;
const MAX_THUMB_BYTES: usize = 512 * 1024;
const LONG_EDGE: u32 = 320;
const MAX_EMBEDDED_EDGE: u32 = 4096;
pub const MAX_MEMORY_BYTES: usize = 128 * 1024 * 1024;
const QUEUE_LIMIT: Duration = Duration::from_secs(4);
const SOURCE_LIMIT: Duration = Duration::from_secs(12);
const RENDER_LIMIT: Duration = Duration::from_secs(4);
static SOURCE_SLOTS: Semaphore = Semaphore::const_new(3);
static RENDER_SLOTS: Semaphore = Semaphore::const_new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DesignFormat {
    Pdf,
    Ai,
    Eps,
}

impl DesignFormat {
    pub fn from_metadata(mime: &str, filename: &str) -> Option<Self> {
        let extension = filename
            .rsplit_once('.')
            .map(|(_, ext)| ext.trim().to_ascii_lowercase());
        let mime = mime.split(';').next()?.trim().to_ascii_lowercase();
        match (extension.as_deref(), mime.as_str()) {
            (Some("ai"), _)
            | (_, "application/illustrator" | "application/vnd.adobe.illustrator") => {
                Some(Self::Ai)
            }
            (Some("eps"), _)
            | (
                _,
                "application/postscript"
                | "application/eps"
                | "application/x-eps"
                | "image/eps"
                | "image/x-eps",
            ) => Some(Self::Eps),
            (Some("pdf"), _) | (_, "application/pdf") => Some(Self::Pdf),
            _ => None,
        }
    }

    fn argument(self) -> &'static str {
        match self {
            Self::Pdf => "pdf",
            Self::Ai => "ai",
            Self::Eps => "eps",
        }
    }
}

async fn reserve(slots: &Semaphore) -> Result<SemaphorePermit<'_>, &'static str> {
    tokio::time::timeout(QUEUE_LIMIT, slots.acquire())
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or("attachment_preview_busy")
}

/// Limit upstream reads and buffered originals independently of the renderer.
/// A slow Gmail or cache read must not occupy the only worker slot.
pub(crate) async fn render(
    format: DesignFormat,
    source: impl Future<Output = Result<Arc<Vec<u8>>, MailAssetReadError>>,
) -> Result<Vec<u8>, &'static str> {
    let source_slot = reserve(&SOURCE_SLOTS).await?;
    let bytes = tokio::time::timeout(SOURCE_LIMIT, source)
        .await
        .map_err(|_| "attachment_preview_timeout")?
        .map_err(|error| error.code)?;
    if bytes.len() > MAX_SOURCE_BYTES {
        return Err("mail_size_limit");
    }
    if bytes.is_empty() {
        return Err("attachment_preview_unavailable");
    }
    let _renderer = reserve(&RENDER_SLOTS).await?;
    drop(source_slot);
    render_worker(format, &bytes).await
}

async fn render_worker(format: DesignFormat, bytes: &[u8]) -> Result<Vec<u8>, &'static str> {
    let failure = "attachment_preview_failed";
    let executable = std::env::current_exe().map_err(|_| failure)?;
    let mut child = tokio::process::Command::new(executable)
        .args(["--render-mail-thumbnail", format.argument()])
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| failure)?;
    let mut input = child.stdin.take().ok_or(failure)?;
    let mut output = child
        .stdout
        .take()
        .ok_or(failure)?
        .take(MAX_THUMB_BYTES as u64 + 1);
    let mut data = Vec::new();
    let result = tokio::time::timeout(RENDER_LIMIT, async {
        let write = async move { input.write_all(bytes).await };
        let (sent, read) = tokio::join!(write, output.read_to_end(&mut data));
        let status = child.wait().await.map_err(|_| failure)?;
        if !status.success() {
            return Err("attachment_preview_unavailable");
        }
        sent.map_err(|_| failure)?;
        read.map_err(|_| failure)?;
        if data.len() > MAX_THUMB_BYTES
            || !crate::mail_asset_reader::validate_image_magic_bytes("image/webp", &data)
        {
            return Err(failure);
        }
        Ok(data)
    })
    .await;
    match result {
        Ok(output) => output,
        Err(_) => {
            let _ = child.kill().await;
            Err("attachment_preview_timeout")
        }
    }
}

/// Worker entry point. Inputs are only the trusted mode argument and bounded
/// bytes over stdin. Never interpret PostScript or open document links.
pub fn render_stdio() -> Option<()> {
    #[cfg(target_os = "linux")]
    {
        // RLIMIT_AS includes the server executable already mapped at exec. On
        // x86-64 the debug worker starts at ~131 MiB vs ~53 MiB in release.
        // Allow for the larger mapping without raising the writable data limit.
        let data = MAX_MEMORY_BYTES as u64;
        let address_space = if cfg!(debug_assertions) {
            data + 96 * 1024 * 1024
        } else {
            data
        };
        rlimit::Resource::DATA.set(data, data).ok()?;
        rlimit::Resource::AS
            .set(address_space, address_space)
            .ok()?;
    }
    #[cfg(unix)]
    rlimit::Resource::CORE.set(0, 0).ok()?;
    let format = match std::env::args().nth(2)?.as_str() {
        "pdf" => DesignFormat::Pdf,
        "ai" => DesignFormat::Ai,
        "eps" => DesignFormat::Eps,
        _ => return None,
    };
    let mut bytes = Vec::new();
    std::io::stdin()
        .take(MAX_SOURCE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.is_empty() || bytes.len() > MAX_SOURCE_BYTES {
        return None;
    }
    let thumbnail = match format {
        DesignFormat::Pdf if bytes.starts_with(b"%PDF-") => render_pdf(bytes),
        // Illustrator imports may carry a prefix. Match the manual preview's
        // PDF header window without relaxing ordinary PDF signature checks.
        DesignFormat::Ai
            if bytes[..bytes.len().min(1024)]
                .windows(5)
                .any(|w| w == b"%PDF-") =>
        {
            render_pdf(bytes)
        }
        DesignFormat::Ai | DesignFormat::Eps => embedded_tiff(&bytes),
        DesignFormat::Pdf => None,
    }?;
    let mut output = Cursor::new(Vec::new());
    thumbnail.write_to(&mut output, ImageFormat::WebP).ok()?;
    let output = output.into_inner();
    (output.len() <= MAX_THUMB_BYTES).then_some(())?;
    std::io::stdout().write_all(&output).ok()
}

fn render_pdf(bytes: Vec<u8>) -> Option<DynamicImage> {
    let pdf = Pdf::new(bytes).ok()?;
    let page = pdf.pages().first()?;
    let (width, height) = page.render_dimensions();
    if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
        return None;
    }
    let scale = LONG_EDGE as f32 / width.max(height);
    let pixmap = hayro::render(
        page,
        &hayro::RenderCache::new(),
        &InterpreterSettings::default(),
        &hayro::RenderSettings::default(),
        &hayro::PixmapSettings {
            x_scale: scale.max(1.0 / width),
            y_scale: scale.max(1.0 / height),
            bg_color: hayro::vello_cpu::color::palette::css::WHITE,
        },
    );
    let rgba = image::RgbaImage::from_vec(
        pixmap.width().into(),
        pixmap.height().into(),
        pixmap.data_as_u8_slice().to_vec(),
    )?;
    Some(DynamicImage::ImageRgba8(rgba))
}

fn embedded_tiff(bytes: &[u8]) -> Option<DynamicImage> {
    if bytes.len() < 30 || !bytes.starts_with(&[0xc5, 0xd0, 0xd3, 0xc6]) {
        return None;
    }
    let offset = u32::from_le_bytes(bytes[20..24].try_into().ok()?) as usize;
    let length = u32::from_le_bytes(bytes[24..28].try_into().ok()?) as usize;
    if offset < 30 || length == 0 {
        return None;
    }
    let embedded = bytes.get(offset..offset.checked_add(length)?)?;
    let mut reader = ImageReader::with_format(Cursor::new(embedded), ImageFormat::Tiff);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_EMBEDDED_EDGE);
    limits.max_image_height = Some(MAX_EMBEDDED_EDGE);
    limits.max_alloc = Some(32 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?;
    Some(image.thumbnail(LONG_EDGE, LONG_EDGE))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn slow_reads_do_not_occupy_the_renderer_and_cancellation_releases_capacity() {
        let (started, reading) = tokio::sync::oneshot::channel();
        let slow = tokio::spawn(render(DesignFormat::Pdf, async move {
            started.send(()).unwrap();
            std::future::pending().await
        }));
        reading.await.unwrap();
        assert_eq!(RENDER_SLOTS.available_permits(), 1);
        let error = render(DesignFormat::Ai, async {
            Err(MailAssetReadError::new("mail_reauth_required", "", false))
        })
        .await;
        assert_eq!(error.unwrap_err(), "mail_reauth_required");
        slow.abort();
        assert!(slow.await.unwrap_err().is_cancelled());
        assert_eq!(SOURCE_SLOTS.available_permits(), 3);
    }

    #[test]
    fn metadata_stays_in_sync_with_the_design_preview_types() {
        use DesignFormat::*;
        assert_eq!(
            DesignFormat::from_metadata("application/pdf", "file.AI "),
            Some(Ai)
        );
        assert_eq!(
            DesignFormat::from_metadata("Application/PDF; name=file", "file"),
            Some(Pdf)
        );
        assert_eq!(
            DesignFormat::from_metadata("image/x-eps", "file"),
            Some(Eps)
        );
        assert_eq!(DesignFormat::from_metadata("text/plain", "file.txt"), None);
    }
}
