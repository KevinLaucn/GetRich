#![cfg(unix)]

use std::io::{Cursor, Write};
use std::process::{Command, Stdio};

use image::{DynamicImage, ImageFormat, Rgb, RgbImage};

// Two pages with different colors. The thumbnail must use the first page.
fn two_page_pdf(prefix: &[u8]) -> Vec<u8> {
    let mut pdf = prefix.to_vec();
    pdf.extend(b"%PDF-1.4\n");
    let mut offsets = Vec::new();
    let red = "1 0 0 rg 0 0 100 50 re f\n0 g BT /F1 12 Tf 15 15 Td (Invoice) Tj ET\n";
    let blue = "0 0 1 rg 0 0 100 50 re f\n";
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".into(),
        "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>".into(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 50] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>"
            .into(),
        format!("<< /Length {} >>\nstream\n{red}endstream", red.len()),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 50] /Resources << >> /Contents 6 0 R >>"
            .into(),
        format!("<< /Length {} >>\nstream\n{blue}endstream", blue.len()),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into(),
    ];
    for (index, object) in objects.iter().enumerate() {
        offsets.push(pdf.len());
        writeln!(pdf, "{} 0 obj\n{object}\nendobj", index + 1).unwrap();
    }
    let xref = pdf.len();
    write!(pdf, "xref\n0 8\n0000000000 65535 f \n").unwrap();
    for offset in offsets {
        writeln!(pdf, "{offset:010} 00000 n ").unwrap();
    }
    writeln!(
        pdf,
        "trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF"
    )
    .unwrap();
    pdf
}

fn binary_eps(width: u32, height: u32) -> Vec<u8> {
    let mut tiff = Cursor::new(Vec::new());
    DynamicImage::ImageRgb8(RgbImage::from_pixel(width, height, Rgb([0, 128, 0])))
        .write_to(&mut tiff, ImageFormat::Tiff)
        .unwrap();
    let tiff = tiff.into_inner();
    let postscript = b"%!PS-Adobe-3.0 EPSF-3.0\n";
    let offset = (30 + postscript.len()) as u32;
    let mut bytes = vec![0; 30];
    bytes[..4].copy_from_slice(&[0xc5, 0xd0, 0xd3, 0xc6]);
    bytes[4..8].copy_from_slice(&30u32.to_le_bytes());
    bytes[8..12].copy_from_slice(&(postscript.len() as u32).to_le_bytes());
    bytes[20..24].copy_from_slice(&offset.to_le_bytes());
    bytes[24..28].copy_from_slice(&(tiff.len() as u32).to_le_bytes());
    bytes.extend(postscript);
    bytes.extend(tiff);
    bytes
}

fn render(format: &str, bytes: &[u8]) -> Option<RgbImage> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_getrich-app"))
        .args(["--render-mail-thumbnail", format])
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(bytes).unwrap();
    let result = child.wait_with_output().unwrap();
    if !result.status.success() {
        assert!(result.stdout.is_empty());
        return None;
    }
    assert!(result.stdout.len() <= 512 * 1024);
    Some(
        image::load_from_memory_with_format(&result.stdout, ImageFormat::WebP)
            .unwrap()
            .to_rgb8(),
    )
}

#[test]
fn renders_first_page_of_pdf_and_pdf_compatible_ai() {
    let pdf = two_page_pdf(b"");
    for format in ["pdf", "ai"] {
        let image = render(format, &pdf).expect("preview available");
        assert_eq!(image.dimensions(), (320, 160));
        assert_eq!(*image.get_pixel(10, 10), Rgb([255, 0, 0]));
        assert!(image.pixels().any(|p| p[0] < 32), "font rendered");
    }
    let prefixed = two_page_pdf(b"\r\n");
    assert!(render("ai", &prefixed).is_some());
    assert!(render("pdf", &prefixed).is_none());
}

#[test]
fn uses_eps_embedded_tiff_and_rejects_incomplete_or_unsupported_documents() {
    let embedded = binary_eps(640, 320);
    for format in ["eps", "ai"] {
        let image = render(format, &embedded).expect("embedded image available");
        assert_eq!(image.dimensions(), (320, 160));
        assert_eq!(*image.get_pixel(4, 4), Rgb([0, 128, 0]));
        assert!(render(format, &embedded[..32]).is_none());
        assert!(render(format, b"%!PS-Adobe-3.0 EPSF-3.0\nshowpage\n").is_none());
    }
    assert!(render("eps", &binary_eps(4097, 1)).is_none());
    assert!(render("eps", &[]).is_none());
    assert!(render("pdf", b"%PDF-1.7\nbroken").is_none());
    assert!(render("pdf", &vec![0; 8 * 1024 * 1024 + 1]).is_none());
}
