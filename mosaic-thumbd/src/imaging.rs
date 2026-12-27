//! In-process and helper-process image generation.

use crate::exif_thumb;
use crate::jobs::Budget;
use fast_image_resize::images::Image as FirImage;
use fast_image_resize::{IntoImageView, PixelType, Resizer};
use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, ImageDecoder, ImageReader, Limits};
use jpeg_decoder::{CodingProcess, PixelFormat};
use std::fs::File;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

const HELPER_TIMEOUT: Duration = Duration::from_secs(20);

pub struct Imaging {
    pub vips_bin: Option<PathBuf>,
    pub ffmpeg: String,
    pub budget: Budget,
    pub thumb_size: u32,
    pub quality: u8,
}

/// Runs a helper to completion and returns its stdout, killing it if it hangs.
pub fn run_capture(cmd: &mut Command, input: Option<&[u8]>, timeout: Duration) -> Option<Vec<u8>> {
    let mut child = cmd
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    if let (Some(data), Some(mut stdin)) = (input, child.stdin.take()) {
        let _ = stdin.write_all(data);
    }
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut out = Vec::new();
        let ok = stdout.read_to_end(&mut out).is_ok();
        let _ = tx.send(ok.then_some(out));
    });
    let out = rx.recv_timeout(timeout).ok().flatten();
    if out.is_none() {
        let _ = child.kill();
    }
    let status = child.wait().ok()?;
    out.filter(|_| status.success())
}

fn apply_orientation(img: DynamicImage, orientation: u16) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

/// JPEG has no alpha channel: blend transparent pixels onto white instead of leaving them black.
fn flatten(img: DynamicImage) -> image::RgbImage {
    if !img.color().has_alpha() {
        return img.into_rgb8();
    }
    let rgba = img.into_rgba8();
    let mut out = image::RgbImage::new(rgba.width(), rgba.height());
    for (dst, src) in out.pixels_mut().zip(rgba.pixels()) {
        let a = src[3] as u32;
        for c in 0..3 {
            dst[c] = ((src[c] as u32 * a + 255 * (255 - a) + 127) / 255) as u8;
        }
    }
    out
}

fn encode_jpeg(img: DynamicImage, quality: u8) -> Option<Vec<u8>> {
    let rgb = flatten(img);
    let mut out = Vec::with_capacity(14 * 1024);
    JpegEncoder::new_with_quality(&mut out, quality).encode_image(&rgb).ok()?;
    (!out.is_empty()).then_some(out)
}

fn has_alpha(path: &Path) -> bool {
    let decoder = ImageReader::open(path)
        .ok()
        .and_then(|r| r.with_guessed_format().ok())
        .and_then(|r| r.into_decoder().ok());
    decoder.is_some_and(|d| d.color_type().has_alpha())
}

fn fit(w: u32, h: u32, max_dim: u32) -> (u32, u32) {
    if w <= max_dim && h <= max_dim {
        (w, h)
    } else if w >= h {
        (max_dim, ((h as u64 * max_dim as u64) / w as u64).max(1) as u32)
    } else {
        (((w as u64 * max_dim as u64) / h as u64).max(1) as u32, max_dim)
    }
}

fn resize(img: DynamicImage, max_dim: u32) -> Option<DynamicImage> {
    let (src_w, src_h) = (img.width(), img.height());
    if src_w == 0 || src_h == 0 {
        return None;
    }
    let (dst_w, dst_h) = fit(src_w, src_h, max_dim);
    if (dst_w, dst_h) == (src_w, src_h) {
        return Some(img);
    }
    let pixel_type = match img.pixel_type() {
        Some(pt @ (PixelType::U8 | PixelType::U8x2 | PixelType::U8x3 | PixelType::U8x4)) => pt,
        _ => return Some(img.thumbnail(max_dim, max_dim)),
    };
    let mut dst = FirImage::new(dst_w, dst_h, pixel_type);
    if Resizer::new().resize(&img, &mut dst, None).is_err() {
        return Some(img.thumbnail(max_dim, max_dim));
    }
    let raw = dst.into_vec();
    match pixel_type {
        PixelType::U8 => image::GrayImage::from_raw(dst_w, dst_h, raw).map(DynamicImage::ImageLuma8),
        PixelType::U8x2 => image::GrayAlphaImage::from_raw(dst_w, dst_h, raw).map(DynamicImage::ImageLumaA8),
        PixelType::U8x3 => image::RgbImage::from_raw(dst_w, dst_h, raw).map(DynamicImage::ImageRgb8),
        _ => image::RgbaImage::from_raw(dst_w, dst_h, raw).map(DynamicImage::ImageRgba8),
    }
}

/// Large JPEG: let the IDCT scale by 1/2, 1/4 or 1/8, so the full bitmap never exists in memory.
/// `None` means "not applicable", the caller falls back to a full decode.
fn decode_scaled_jpeg(path: &Path, max_dim: u32, budget: &Budget) -> Option<DynamicImage> {
    let mut dec = jpeg_decoder::Decoder::new(BufReader::new(File::open(path).ok()?));
    dec.read_info().ok()?;
    let info = dec.info()?;
    let (w, h) = (info.width as u32, info.height as u32);
    let (tw, th) = fit(w, h, max_dim);
    if w < tw * 2 || h < th * 2 || !matches!(info.pixel_format, PixelFormat::RGB24 | PixelFormat::L8) {
        return None;
    }
    let (sw, sh) = dec.scale(tw as u16, th as u16).ok()?;
    // Component planes + interleaved output; progressive files also keep every coefficient.
    let mut cost = sw as usize * sh as usize * 6;
    if info.coding_process == CodingProcess::DctProgressive {
        cost += w as usize * h as usize * 6;
    }
    let _guard = budget.acquire(cost)?;
    let px = dec.decode().ok()?;
    match info.pixel_format {
        PixelFormat::L8 => image::GrayImage::from_raw(sw as u32, sh as u32, px).map(DynamicImage::ImageLuma8),
        _ => image::RgbImage::from_raw(sw as u32, sh as u32, px).map(DynamicImage::ImageRgb8),
    }
}

fn render(path: &Path, max_dim: u32, quality: u8, orientation: u16, budget: &Budget) -> Option<Vec<u8>> {
    let small = match decode_scaled_jpeg(path, max_dim, budget) {
        Some(img) => resize(img, max_dim)?,
        None => {
            let open = || ImageReader::open(path).ok()?.with_guessed_format().ok();
            let (w, h) = open()?.into_dimensions().ok()?;
            let _guard = budget.acquire((w as usize).checked_mul(h as usize)?.checked_mul(4)?)?;
            let mut reader = open()?;
            let mut limits = Limits::default();
            limits.max_alloc = Some(budget.max as u64);
            reader.limits(limits);
            resize(reader.decode().ok()?, max_dim)?
        }
    };
    // Orienting after the resize touches a fraction of the pixels
    encode_jpeg(apply_orientation(small, orientation), quality)
}

impl Imaging {
    fn via_vips(&self, path: &Path, max_dim: u32, quality: u8) -> Option<Vec<u8>> {
        let vips = self.vips_bin.as_deref()?;
        let req = serde_json::json!({
            "cmd": "thumbnail",
            "input": path.to_str()?,
            "output": "out.jpg",
            "stdout": true,
            "width": max_dim,
            "height": max_dim,
            "crop": "none",
            "quality": quality,
        });
        run_capture(&mut Command::new(vips), Some(req.to_string().as_bytes()), HELPER_TIMEOUT)
            .filter(|b| b.len() > 100)
    }

    fn ffmpeg_frame(&self, path: &Path, before_input: &[&str]) -> Option<Vec<u8>> {
        let vf = format!("scale={}:-2:force_original_aspect_ratio=decrease", self.thumb_size);
        let mut cmd = Command::new(&self.ffmpeg);
        cmd.args(["-hide_banner", "-loglevel", "error"])
            .args(before_input)
            .arg("-i")
            .arg(path)
            .args(["-an", "-sn", "-dn", "-threads", "1", "-frames:v", "1"])
            .args(["-sws_flags", "fast_bilinear", "-vf", &vf, "-q:v", "6"])
            .args(["-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"]);
        run_capture(&mut cmd, None, HELPER_TIMEOUT).filter(|b| b.len() > 100)
    }

    fn video_thumb(&self, path: &Path) -> Option<Vec<u8>> {
        const PROBE: [&str; 6] = ["-probesize", "500000", "-analyzeduration", "500000", "-skip_loop_filter", "all"];
        let pass = |rest: &[&str]| self.ffmpeg_frame(path, &[&PROBE[..], rest].concat());
        // Keyframe-only decode first, full decode only for unusual streams
        pass(&["-skip_frame", "nokey", "-flags2", "fast", "-ss", "00:00:01"])
            .or_else(|| pass(&["-skip_frame", "nokey", "-flags2", "fast", "-ss", "00:00:00"]))
            .or_else(|| pass(&["-flags2", "fast", "-ss", "00:00:00"]))
    }

    pub fn thumb(&self, path: &Path, mime: &str) -> Option<Vec<u8>> {
        if mime.starts_with("video/") {
            return self.video_thumb(path);
        }
        match mime {
            "image/heic" | "image/heif" => self.via_vips(path, self.thumb_size, self.quality),
            "image/avif" => self
                .via_vips(path, self.thumb_size, self.quality)
                .or_else(|| self.ffmpeg_frame(path, &[])),
            "image/jpeg" => {
                let exif = exif_thumb::read_exif_info(path, 160);
                if let Some(thumb) = exif.thumbnail {
                    if exif.orientation == 1 {
                        return Some(thumb);
                    }
                    let rotated = image::load_from_memory_with_format(&thumb, image::ImageFormat::Jpeg)
                        .ok()
                        .and_then(|dec| encode_jpeg(apply_orientation(dec, exif.orientation), 74));
                    return Some(rotated.unwrap_or(thumb));
                }
                self.via_vips(path, self.thumb_size, self.quality)
                    .or_else(|| render(path, self.thumb_size, self.quality, exif.orientation, &self.budget))
            }
            _ => render(path, self.thumb_size, self.quality, 1, &self.budget),
        }
    }

    pub fn view(&self, path: &Path, mime: &str, max_dim: u32) -> Option<Vec<u8>> {
        let quality = if max_dim <= 1024 { 76 } else { 82 };
        // vips-preview flattens transparent images onto black
        let has_alpha = matches!(mime, "image/png" | "image/webp" | "image/gif") && has_alpha(path);
        let vips = || self.via_vips(path, max_dim, quality);
        let rust = || {
            let orientation = if mime == "image/jpeg" {
                exif_thumb::read_exif_info(path, 160).orientation
            } else {
                1
            };
            render(path, max_dim, quality, orientation, &self.budget)
        };
        if has_alpha {
            rust().or_else(vips)
        } else {
            vips().or_else(rust)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg(w: u32, h: u32) -> Vec<u8> {
        // Left half red, right half blue
        let img = image::RgbImage::from_fn(w, h, |x, _| {
            image::Rgb(if x < w / 2 { [220, 20, 20] } else { [20, 20, 220] })
        });
        encode_jpeg(DynamicImage::ImageRgb8(img), 90).unwrap()
    }

    fn render_bytes(name: &str, data: &[u8], max: u32, orientation: u16, budget: usize) -> Option<DynamicImage> {
        let p = std::env::temp_dir().join(format!("mosaic-test-{}-{name}", std::process::id()));
        std::fs::write(&p, data).unwrap();
        let out = render(&p, max, 90, orientation, &Budget::new(budget));
        std::fs::remove_file(&p).unwrap();
        out.map(|b| image::load_from_memory(&b).unwrap())
    }

    #[test]
    fn large_jpeg_is_scaled_and_oriented_within_a_small_budget() {
        // A full decode would need 2400*1600*4 = 15 MB
        let img = render_bytes("a.jpg", &jpeg(2400, 1600), 280, 6, 4_000_000).unwrap();
        assert_eq!((img.width(), img.height()), (186, 280));
        let top = img.to_rgb8().get_pixel(90, 20).0;
        assert!(top[0] > 150 && top[2] < 90, "{top:?}");
    }

    #[test]
    fn small_jpeg_keeps_its_size() {
        let img = render_bytes("b.jpg", &jpeg(200, 100), 280, 1, 4_000_000).unwrap();
        assert_eq!((img.width(), img.height()), (200, 100));
    }

    #[test]
    fn transparency_becomes_white() {
        let mut png = Vec::new();
        DynamicImage::ImageRgba8(image::RgbaImage::new(600, 600))
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let img = render_bytes("c.png", &png, 280, 1, 4_000_000).unwrap();
        assert!(img.to_rgb8().get_pixel(5, 5).0.iter().all(|&c| c > 250));
    }

    #[test]
    fn oversized_image_is_refused() {
        let mut png = Vec::new();
        DynamicImage::ImageRgb8(image::RgbImage::new(600, 600))
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        assert!(render_bytes("d.png", &png, 280, 1, 1000).is_none());
    }

    #[test]
    fn hanging_helper_is_killed() {
        let start = std::time::Instant::now();
        assert!(run_capture(Command::new("sleep").arg("30"), None, Duration::from_millis(100)).is_none());
        assert!(start.elapsed() < Duration::from_secs(5));
    }
}
