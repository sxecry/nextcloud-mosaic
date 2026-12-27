mod cache;
mod exif_thumb;
mod hmac_sig;

use base64::engine::general_purpose::{STANDARD as BASE64, URL_SAFE_NO_PAD};
use base64::Engine;
use cache::{RamCache, Singleflight};
use fast_image_resize::images::Image as FirImage;
use fast_image_resize::{IntoImageView, Resizer};
use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, ImageReader};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{self, Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};
use tiny_http::{Header, Method, Response, Server, StatusCode};

struct Config {
    bind: String,
    root: PathBuf,
    secret_file: Option<PathBuf>,
    vaapi_device: String,
    vips_bin: Option<PathBuf>,
    ffmpeg: String,
    ffprobe: String,
    cache_mb: usize,
    threads: usize,
    thumb_size: u32,
    quality: u8,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:47799".to_string(),
            root: PathBuf::from("/var/www/nextcloud/data"),
            secret_file: None,
            vaapi_device: "/dev/dri/renderD128".to_string(),
            vips_bin: None,
            ffmpeg: "/usr/bin/ffmpeg".to_string(),
            ffprobe: "/usr/bin/ffprobe".to_string(),
            cache_mb: 400,
            threads: 8,
            thumb_size: 280,
            quality: 66,
        }
    }
}

fn parse_args() -> Config {
    let mut cfg = Config::default();
    let args: Vec<String> = env::args().collect();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--bind" if i + 1 < args.len() => {
                cfg.bind = args[i + 1].clone();
                i += 2;
            }
            "--root" if i + 1 < args.len() => {
                cfg.root = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--secret-file" if i + 1 < args.len() => {
                cfg.secret_file = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--vaapi-device" if i + 1 < args.len() => {
                cfg.vaapi_device = args[i + 1].clone();
                i += 2;
            }
            "--vips-bin" if i + 1 < args.len() => {
                cfg.vips_bin = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--ffmpeg" if i + 1 < args.len() => {
                cfg.ffmpeg = args[i + 1].clone();
                i += 2;
            }
            "--ffprobe" if i + 1 < args.len() => {
                cfg.ffprobe = args[i + 1].clone();
                i += 2;
            }
            "--cache-mb" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse() {
                    cfg.cache_mb = v;
                }
                i += 2;
            }
            "--threads" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<usize>() {
                    cfg.threads = v.max(1);
                }
                i += 2;
            }
            "--thumb-size" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<u32>() {
                    cfg.thumb_size = v.max(64);
                }
                i += 2;
            }
            "--quality" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<u8>() {
                    cfg.quality = v.clamp(20, 95);
                }
                i += 2;
            }
            _ => i += 1,
        }
    }
    cfg
}

struct VideoSemaphore {
    state: Mutex<usize>,
    cvar: Condvar,
    max: usize,
}

impl VideoSemaphore {
    fn new(max: usize) -> Self {
        Self {
            state: Mutex::new(0),
            cvar: Condvar::new(),
            max,
        }
    }

    fn acquire(&self) -> VideoPermit<'_> {
        let mut active = self.state.lock().unwrap();
        while *active >= self.max {
            active = self.cvar.wait(active).unwrap();
        }
        *active += 1;
        VideoPermit { sem: self }
    }

    fn acquire_owned(self: &Arc<Self>) -> OwnedVideoPermit {
        let mut active = self.state.lock().unwrap();
        while *active >= self.max {
            active = self.cvar.wait(active).unwrap();
        }
        *active += 1;
        OwnedVideoPermit { sem: self.clone() }
    }
}

struct VideoPermit<'a> {
    sem: &'a VideoSemaphore,
}

impl Drop for VideoPermit<'_> {
    fn drop(&mut self) {
        let mut active = self.sem.state.lock().unwrap();
        *active = active.saturating_sub(1);
        self.sem.cvar.notify_one();
    }
}

struct OwnedVideoPermit {
    sem: Arc<VideoSemaphore>,
}

impl Drop for OwnedVideoPermit {
    fn drop(&mut self) {
        let mut active = self.sem.state.lock().unwrap();
        *active = active.saturating_sub(1);
        self.sem.cvar.notify_one();
    }
}

#[derive(Deserialize)]
struct BatchRequest {
    items: Vec<BatchItem>,
    #[serde(default)]
    lookahead: Vec<BatchItem>,
}

#[derive(Deserialize)]
struct BatchItem {
    id: u64,
    path: String,
    mtime: i64,
    mime: String,
}

#[derive(Deserialize)]
struct SignedPayload {
    i: u64,
    m: i64,
    p: String,
    t: String,
    e: u64,
}

#[derive(Serialize)]
struct BatchResponse {
    thumbs: HashMap<String, String>,
}

#[derive(Serialize)]
struct HealthResponse {
    ok: bool,
    cached: usize,
    #[serde(rename = "cacheBytes")]
    cache_bytes: usize,
    #[serde(rename = "hmacEnabled")]
    hmac_enabled: bool,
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

fn encode_jpeg(img: &DynamicImage, quality: u8) -> Option<Vec<u8>> {
    let rgb = img.to_rgb8();
    let mut out = Vec::with_capacity(14 * 1024);
    let mut encoder = JpegEncoder::new_with_quality(&mut out, quality);
    encoder.encode_image(&rgb).ok()?;
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn resize_and_encode(img: DynamicImage, max_dim: u32, quality: u8) -> Option<Vec<u8>> {
    let src_w = img.width();
    let src_h = img.height();
    if src_w == 0 || src_h == 0 {
        return None;
    }
    let (dst_w, dst_h) = if src_w <= max_dim && src_h <= max_dim {
        (src_w, src_h)
    } else if src_w >= src_h {
        let h = ((src_h as u64 * max_dim as u64) / src_w as u64).max(1) as u32;
        (max_dim, h)
    } else {
        let w = ((src_w as u64 * max_dim as u64) / src_h as u64).max(1) as u32;
        (w, max_dim)
    };

    if dst_w == src_w && dst_h == src_h {
        return encode_jpeg(&img, quality);
    }

    let pixel_type = match img.pixel_type() {
        Some(pt) => pt,
        None => return encode_jpeg(&img.thumbnail(max_dim, max_dim), quality),
    };
    let mut dst_image = FirImage::new(dst_w, dst_h, pixel_type);
    let mut resizer = Resizer::new();
    if resizer.resize(&img, &mut dst_image, None).is_err() {
        return encode_jpeg(&img.thumbnail(max_dim, max_dim), quality);
    }

    let dyn_dst = match pixel_type {
        fast_image_resize::PixelType::U8 => {
            image::GrayImage::from_raw(dst_w, dst_h, dst_image.into_vec()).map(DynamicImage::ImageLuma8)
        }
        fast_image_resize::PixelType::U8x2 => {
            image::GrayAlphaImage::from_raw(dst_w, dst_h, dst_image.into_vec()).map(DynamicImage::ImageLumaA8)
        }
        fast_image_resize::PixelType::U8x3 => {
            image::RgbImage::from_raw(dst_w, dst_h, dst_image.into_vec()).map(DynamicImage::ImageRgb8)
        }
        fast_image_resize::PixelType::U8x4 => {
            image::RgbaImage::from_raw(dst_w, dst_h, dst_image.into_vec()).map(DynamicImage::ImageRgba8)
        }
        _ => Some(img.thumbnail(max_dim, max_dim)),
    }?;

    encode_jpeg(&dyn_dst, quality)
}

fn run_ffmpeg_thumb(ffmpeg: &str, path: &Path, vf: &str, seek: &str, keyframe_only: bool) -> Option<Vec<u8>> {
    let mut cmd = Command::new(ffmpeg);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-probesize",
        "500000",
        "-analyzeduration",
        "500000",
        "-skip_loop_filter",
        "all",
    ]);
    if keyframe_only {
        cmd.args(["-skip_frame", "nokey"]);
    }
    cmd.args(["-flags2", "fast", "-ss", seek, "-i"])
        .arg(path)
        .args([
            "-an",
            "-sn",
            "-dn",
            "-threads",
            "1",
            "-frames:v",
            "1",
            "-sws_flags",
            "fast_bilinear",
            "-vf",
            vf,
            "-q:v",
            "6",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let output = cmd.output().ok()?;
    if output.status.success() && output.stdout.len() > 100 {
        Some(output.stdout)
    } else {
        None
    }
}

fn generate_video_thumb(ffmpeg: &str, path: &Path, max_dim: u32, sem: &VideoSemaphore) -> Option<Vec<u8>> {
    let _permit = sem.acquire();
    let vf = format!("scale={max_dim}:-2:force_original_aspect_ratio=decrease");
    // Fast keyframe-only decode first
    if let Some(b) = run_ffmpeg_thumb(ffmpeg, path, &vf, "00:00:01", true) {
        return Some(b);
    }
    if let Some(b) = run_ffmpeg_thumb(ffmpeg, path, &vf, "00:00:00", true) {
        return Some(b);
    }
    // Fallback without skip_frame nokey for unusual streams
    run_ffmpeg_thumb(ffmpeg, path, &vf, "00:00:00", false)
}

fn generate_via_vips(vips_bin: Option<&Path>, path: &Path, max_dim: u32, quality: u8) -> Option<Vec<u8>> {
    let vips = vips_bin?;
    if !vips.is_file() {
        return None;
    }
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
    let mut child = Command::new(vips)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(req.to_string().as_bytes());
    }
    let output = child.wait_with_output().ok()?;
    if output.status.success() && output.stdout.len() > 100 {
        Some(output.stdout)
    } else {
        None
    }
}

fn generate_heic_thumb(vips_bin: Option<&Path>, path: &Path, max_dim: u32, quality: u8) -> Option<Vec<u8>> {
    generate_via_vips(vips_bin, path, max_dim, quality)
}

fn get_or_generate_view_jpeg(
    id: u64,
    mtime: i64,
    path: &Path,
    mime: &str,
    max_dim: u32,
    canon_root: &Path,
    vips_bin: Option<&Path>,
    cache: &RamCache,
    flight: &Singleflight,
) -> Option<Arc<Vec<u8>>> {
    let clamped_dim = if max_dim <= 1024 { 1024u32 } else { 2560u32 };
    let quality = if clamped_dim <= 1024 { 76u8 } else { 82u8 };
    let key = (id, mtime, clamped_dim);
    if let Some(hit) = cache.get(key) {
        return Some(hit);
    }

    flight.run(key, || {
        if let Some(hit) = cache.get(key) {
            return Some(hit);
        }
        let canon = fs::canonicalize(path).ok()?;
        if !canon.starts_with(canon_root) || !canon.is_file() {
            return None;
        }

        // Optional libvips JSON-stdin path (handles HEIC/UHDR/EXIF/ICC), pure-Rust fallback otherwise
        let jpeg_bytes = if let Some(b) = generate_via_vips(vips_bin, &canon, clamped_dim, quality) {
            b
        } else {
            let exif = if mime == "image/jpeg" {
                exif_thumb::read_exif_info(&canon, 160)
            } else {
                exif_thumb::ExifInfo {
                    orientation: 1,
                    thumbnail: None,
                }
            };
            let reader = ImageReader::open(&canon).ok()?.with_guessed_format().ok()?;
            let dec = reader.decode().ok()?;
            let oriented = apply_orientation(dec, exif.orientation);
            resize_and_encode(oriented, clamped_dim, quality)?
        };

        let arc = Arc::new(jpeg_bytes);
        cache.insert(key, arc.clone());
        Some(arc)
    })
}

fn parse_query_w(raw_url: &str) -> u32 {
    if let Some(q) = raw_url.split('?').nth(1) {
        for pair in q.split('&') {
            if let Some(val) = pair.strip_prefix("w=") {
                if let Ok(v) = val.parse::<u32>() {
                    return v;
                }
            }
        }
    }
    2560
}

fn get_or_generate_jpeg(
    id: u64,
    mtime: i64,
    path: &Path,
    mime: &str,
    canon_root: &Path,
    ffmpeg: &str,
    vips_bin: Option<&Path>,
    cache: &RamCache,
    flight: &Singleflight,
    video_sem: &VideoSemaphore,
    thumb_size: u32,
    quality: u8,
) -> Option<Arc<Vec<u8>>> {
    let key = (id, mtime, 0);
    if let Some(hit) = cache.get(key) {
        return Some(hit);
    }

    flight.run(key, || {
        if let Some(hit) = cache.get(key) {
            return Some(hit);
        }

        let canon = fs::canonicalize(path).ok()?;
        if !canon.starts_with(canon_root) || !canon.is_file() {
            return None;
        }

        let jpeg_bytes = if mime.starts_with("video/") {
            generate_video_thumb(ffmpeg, &canon, thumb_size, video_sem)?
        } else if mime == "image/heic" || mime == "image/heif" {
            generate_heic_thumb(vips_bin, &canon, thumb_size, quality)?
        } else if mime == "image/jpeg" {
            let exif = exif_thumb::read_exif_info(&canon, 160);
            if let Some(thumb) = exif.thumbnail {
                if exif.orientation == 1 {
                    thumb
                } else if let Ok(dec) =
                    image::load_from_memory_with_format(&thumb, image::ImageFormat::Jpeg)
                {
                    let rotated = apply_orientation(dec, exif.orientation);
                    encode_jpeg(&rotated, 74).unwrap_or(thumb)
                } else {
                    thumb
                }
            } else {
                let reader = ImageReader::open(&canon).ok()?.with_guessed_format().ok()?;
                let dec = reader.decode().ok()?;
                let oriented = apply_orientation(dec, exif.orientation);
                resize_and_encode(oriented, thumb_size, quality)?
            }
        } else {
            let reader = ImageReader::open(&canon).ok()?.with_guessed_format().ok()?;
            let dec = reader.decode().ok()?;
            resize_and_encode(dec, thumb_size, quality)?
        };

        let arc = Arc::new(jpeg_bytes);
        cache.insert(key, arc.clone());
        Some(arc)
    })
}

struct StreamingChildReader {
    prefix: Cursor<Vec<u8>>,
    stdout: ChildStdout,
    child: Child,
    _permit: Option<OwnedVideoPermit>,
}

impl Read for StreamingChildReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.prefix.read(buf)?;
        if n > 0 {
            return Ok(n);
        }
        self.stdout.read(buf)
    }
}

impl Drop for StreamingChildReader {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn try_spawn_ffmpeg(ffmpeg: &str, args: Vec<String>) -> Option<StreamingChildReader> {
    let mut child = Command::new(ffmpeg)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let mut stdout = child.stdout.take()?;
    let mut probe = vec![0u8; 16 * 1024];
    let n = match stdout.read(&mut probe) {
        Ok(n) if n > 0 => n,
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
    };
    probe.truncate(n);

    Some(StreamingChildReader {
        prefix: Cursor::new(probe),
        stdout,
        child,
        _permit: None,
    })
}

#[derive(Serialize, Clone)]
struct VideoInfo {
    duration: f64,
    width: u32,
    height: u32,
    #[serde(skip_serializing)]
    raw_width: u32,
    #[serde(skip_serializing)]
    raw_height: u32,
    #[serde(skip_serializing)]
    rotation: i32,
    qualities: Vec<u32>,
    #[serde(rename = "defaultQuality")]
    default_quality: String,
}

struct VideoInfoCache {
    map: Mutex<HashMap<(u64, i64), VideoInfo>>,
}

impl VideoInfoCache {
    fn new() -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
        }
    }

    fn get(&self, key: (u64, i64)) -> Option<VideoInfo> {
        self.map.lock().ok()?.get(&key).cloned()
    }

    fn insert(&self, key: (u64, i64), info: VideoInfo) {
        if let Ok(mut g) = self.map.lock() {
            if g.len() > 2048 {
                g.clear();
            }
            g.insert(key, info);
        }
    }
}

fn probe_video_info(ffprobe: &str, path: &Path) -> Option<VideoInfo> {
    let output = Command::new(ffprobe)
        .args([
            "-hide_banner",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "format=duration:stream=width,height:stream_tags=rotate:stream_side_data=rotation",
            "-of",
            "json",
        ])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let v: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let duration = v
        .get("format")
        .and_then(|f| f.get("duration"))
        .and_then(|d| {
            d.as_f64()
                .or_else(|| d.as_str().and_then(|s| s.parse::<f64>().ok()))
        })
        .unwrap_or(0.0);
    let stream = v.get("streams").and_then(|s| s.get(0))?;
    let mut width = stream.get("width").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
    let mut height = stream.get("height").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
    if width == 0 || height == 0 {
        return None;
    }

    let mut rotation = stream
        .get("tags")
        .and_then(|t| t.get("rotate"))
        .and_then(|r| {
            r.as_i64()
                .or_else(|| r.as_str().and_then(|s| s.parse::<i64>().ok()))
        })
        .unwrap_or(0) as i32;
    if rotation == 0 {
        if let Some(arr) = stream.get("side_data_list").and_then(|a| a.as_array()) {
            for sd in arr {
                if let Some(rot) = sd.get("rotation").and_then(|r| r.as_i64()) {
                    rotation = rot as i32;
                    break;
                }
            }
        }
    }
    let raw_width = width;
    let raw_height = height;
    if rotation.abs() % 180 == 90 {
        std::mem::swap(&mut width, &mut height);
    }

    let short_side = width.min(height);
    let qualities: Vec<u32> = [480u32, 720, 1080, 1440]
        .into_iter()
        .filter(|&q| q <= short_side)
        .collect();
    let default_quality = if qualities.contains(&480) {
        "480".to_string()
    } else {
        "orig".to_string()
    };

    Some(VideoInfo {
        duration,
        width,
        height,
        raw_width,
        raw_height,
        rotation,
        qualities,
        default_quality,
    })
}

fn spawn_video_stream(
    ffmpeg: &str,
    vaapi_device: &str,
    path: &Path,
    start_sec: Option<f64>,
    req_quality: Option<u32>,
    info: Option<&VideoInfo>,
) -> Option<StreamingChildReader> {
    let path_str = path.to_str()?.to_string();
    let ss_args = |args: &mut Vec<String>| {
        if let Some(s) = start_sec {
            if s > 0.1 && s.is_finite() {
                args.push("-ss".to_string());
                args.push(format!("{s:.2}"));
            }
        }
    };

    let (target_q, is_portrait, raw_is_portrait, rotation) = match info {
        Some(vi) => {
            let short = vi.width.min(vi.height);
            let q = req_quality.filter(|&qv| qv < short);
            (
                q,
                vi.height > vi.width,
                vi.raw_height > vi.raw_width,
                vi.rotation,
            )
        }
        None => (req_quality, false, false, 0),
    };

    let qp = match target_q {
        Some(480) => "26",
        Some(720) => "25",
        Some(1080) => "24",
        Some(1440) => "24",
        _ => "25",
    };

    let tail = [
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-ac",
        "2",
        "-flush_packets",
        "1",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        "pipe:1",
    ];

    let norm_rot = ((rotation % 360) + 360) % 360;
    let transpose_opt = match norm_rot {
        0 => Some(None),
        270 => Some(Some("clock")),   // -90 in MP4 display matrix
        90 => Some(Some("cclock")),   // +90 in MP4 display matrix
        _ => None,                    // 180° handled by Pass 2
    };

    // Pass 1: 100% Zero-copy Intel iGPU (hw decode + scale_vaapi + transpose_vaapi + h264_vaapi)
    if let Some(t_dir) = transpose_opt {
        let mut a1: Vec<String> = vec![
            "-hide_banner",
            "-loglevel",
            "error",
            "-noautorotate",
            "-hwaccel",
            "vaapi",
            "-hwaccel_device",
            vaapi_device,
            "-hwaccel_output_format",
            "vaapi",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        ss_args(&mut a1);
        a1.extend(["-i".to_string(), path_str.clone()]);

        let mut vf_parts: Vec<String> = Vec::new();
        if let Some(q) = target_q {
            if raw_is_portrait {
                vf_parts.push(format!("scale_vaapi=w={q}:h=-2"));
            } else {
                vf_parts.push(format!("scale_vaapi=w=-2:h={q}"));
            }
        }
        if let Some(dir) = t_dir {
            vf_parts.push(format!("transpose_vaapi={dir}"));
        }
        if !vf_parts.is_empty() {
            a1.extend(["-vf".to_string(), vf_parts.join(",")]);
        }
        if t_dir.is_some() {
            a1.extend(["-metadata:s:v:0".to_string(), "rotate=0".to_string()]);
        }
        a1.extend([
            "-c:v".to_string(),
            "h264_vaapi".to_string(),
            "-qp".to_string(),
            qp.to_string(),
            "-g".to_string(),
            "30".to_string(),
            "-bf".to_string(),
            "0".to_string(),
        ]);
        a1.extend(tail.iter().map(|s| s.to_string()));
        if let Some(r) = try_spawn_ffmpeg(ffmpeg, a1) {
            return Some(r);
        }
    }

    // Pass 2: Hardware VA-API decode + fast CPU scale + Intel VA-API encode
    let mut a2: Vec<String> = vec![
        "-hide_banner",
        "-loglevel",
        "error",
        "-hwaccel",
        "vaapi",
        "-hwaccel_device",
        vaapi_device,
        "-vaapi_device",
        vaapi_device,
    ]
    .into_iter()
    .map(String::from)
    .collect();
    ss_args(&mut a2);
    a2.extend(["-i".to_string(), path_str.clone()]);
    let vf2 = match target_q {
        Some(q) if is_portrait => format!("scale={q}:-2:flags=fast_bilinear,format=nv12,hwupload"),
        Some(q) => format!("scale=-2:{q}:flags=fast_bilinear,format=nv12,hwupload"),
        None => "format=nv12,hwupload".to_string(),
    };
    a2.extend([
        "-vf".to_string(),
        vf2,
        "-c:v".to_string(),
        "h264_vaapi".to_string(),
        "-qp".to_string(),
        qp.to_string(),
        "-g".to_string(),
        "30".to_string(),
        "-bf".to_string(),
        "0".to_string(),
    ]);
    a2.extend(tail.iter().map(|s| s.to_string()));
    if let Some(r) = try_spawn_ffmpeg(ffmpeg, a2) {
        return Some(r);
    }

    // Pass 3: Software decode + fast CPU scale + Intel VA-API encode (AV1/10-bit/rare codecs)
    let mut a3: Vec<String> = vec![
        "-hide_banner",
        "-loglevel",
        "error",
        "-vaapi_device",
        vaapi_device,
    ]
    .into_iter()
    .map(String::from)
    .collect();
    ss_args(&mut a3);
    a3.extend(["-i".to_string(), path_str.clone()]);
    let vf3 = match target_q {
        Some(q) if is_portrait => format!("scale={q}:-2:flags=fast_bilinear,format=nv12,hwupload"),
        Some(q) => format!("scale=-2:{q}:flags=fast_bilinear,format=nv12,hwupload"),
        None => "format=nv12,hwupload".to_string(),
    };
    a3.extend([
        "-vf".to_string(),
        vf3,
        "-c:v".to_string(),
        "h264_vaapi".to_string(),
        "-qp".to_string(),
        qp.to_string(),
        "-g".to_string(),
        "30".to_string(),
        "-bf".to_string(),
        "0".to_string(),
    ]);
    a3.extend(tail.iter().map(|s| s.to_string()));
    if let Some(r) = try_spawn_ffmpeg(ffmpeg, a3) {
        return Some(r);
    }

    // Pass 4: Pure software ultrafast zerolatency x264 fallback
    let mut a4: Vec<String> = vec!["-hide_banner", "-loglevel", "error"]
        .into_iter()
        .map(String::from)
        .collect();
    ss_args(&mut a4);
    a4.extend(["-i".to_string(), path_str]);
    let vf4 = match target_q {
        Some(q) if is_portrait => format!("scale={q}:-2:flags=fast_bilinear,format=yuv420p"),
        Some(q) => format!("scale=-2:{q}:flags=fast_bilinear,format=yuv420p"),
        None => "format=yuv420p".to_string(),
    };
    a4.extend([
        "-vf".to_string(),
        vf4,
        "-c:v".to_string(),
        "libx264".to_string(),
        "-preset".to_string(),
        "ultrafast".to_string(),
        "-tune".to_string(),
        "zerolatency".to_string(),
        "-crf".to_string(),
        qp.to_string(),
        "-g".to_string(),
        "30".to_string(),
        "-bf".to_string(),
        "0".to_string(),
    ]);
    a4.extend(tail.iter().map(|s| s.to_string()));
    try_spawn_ffmpeg(ffmpeg, a4)
}

fn parse_query_ss(raw_url: &str) -> Option<f64> {
    let q = raw_url.split('?').nth(1)?;
    for pair in q.split('&') {
        if let Some(val) = pair.strip_prefix("ss=") {
            if let Ok(sec) = val.parse::<f64>() {
                if sec.is_finite() && sec >= 0.0 {
                    return Some(sec);
                }
            }
        }
    }
    None
}

fn parse_query_quality(raw_url: &str) -> Option<u32> {
    let q = raw_url.split('?').nth(1)?;
    for pair in q.split('&') {
        if let Some(val) = pair.strip_prefix("q=") {
            return match val {
                "480" => Some(480),
                "720" => Some(720),
                "1080" => Some(1080),
                "1440" => Some(1440),
                _ => None,
            };
        }
    }
    None
}

fn json_response(status: u16, body: String) -> Response<Cursor<Vec<u8>>> {
    let header = Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap();
    Response::from_string(body)
        .with_status_code(StatusCode(status))
        .with_header(header)
}

fn jpeg_response(bytes: Arc<Vec<u8>>) -> Response<Cursor<Vec<u8>>> {
    let ct = Header::from_bytes(&b"Content-Type"[..], &b"image/jpeg"[..]).unwrap();
    let cc = Header::from_bytes(
        &b"Cache-Control"[..],
        &b"private, max-age=86400, immutable"[..],
    )
    .unwrap();
    Response::from_data(bytes.as_ref().clone())
        .with_status_code(StatusCode(200))
        .with_header(ct)
        .with_header(cc)
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn main() {
    let cfg = parse_args();
    let canon_root = fs::canonicalize(&cfg.root).unwrap_or_else(|e| {
        eprintln!("Failed to canonicalize root {:?}: {}", cfg.root, e);
        std::process::exit(1);
    });

    let secret: Arc<Vec<u8>> = if let Some(ref sf) = cfg.secret_file {
        let raw = fs::read_to_string(sf).unwrap_or_else(|e| {
            eprintln!("Failed to read secret file {:?}: {}", sf, e);
            std::process::exit(1);
        });
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            eprintln!("Secret file {:?} is empty", sf);
            std::process::exit(1);
        }
        Arc::new(trimmed.as_bytes().to_vec())
    } else {
        Arc::new(Vec::new())
    };

    let pool = Arc::new(
        rayon::ThreadPoolBuilder::new()
            .num_threads(cfg.threads)
            .build()
            .expect("failed to build rayon pool"),
    );
    let cache = Arc::new(RamCache::new(cfg.cache_mb * 1024 * 1024));
    let vinfo_cache = Arc::new(VideoInfoCache::new());
    let flight = Arc::new(Singleflight::new());
    let video_sem = Arc::new(VideoSemaphore::new(3));
    let stream_sem = Arc::new(VideoSemaphore::new(6));
    let server = Arc::new(Server::http(&cfg.bind).unwrap_or_else(|e| {
        eprintln!("Failed to bind {}: {}", cfg.bind, e);
        std::process::exit(1);
    }));

    eprintln!(
        "mosaic-thumbd listening on {} (root={:?}, cache={}MB, threads={}, thumb={}px, q={}, hmac={})",
        cfg.bind,
        canon_root,
        cfg.cache_mb,
        cfg.threads,
        cfg.thumb_size,
        cfg.quality,
        !secret.is_empty()
    );

    let vaapi_device = Arc::new(cfg.vaapi_device);
    let vips_bin: Arc<Option<PathBuf>> = Arc::new(cfg.vips_bin);
    let ffmpeg = Arc::new(cfg.ffmpeg);
    let ffprobe = Arc::new(cfg.ffprobe);

    let acceptor_count = 16usize;
    let mut handles = Vec::with_capacity(acceptor_count);
    for _ in 0..acceptor_count {
        let server = server.clone();
        let pool = pool.clone();
        let cache = cache.clone();
        let vinfo_cache = vinfo_cache.clone();
        let flight = flight.clone();
        let video_sem = video_sem.clone();
        let stream_sem = stream_sem.clone();
        let canon_root = canon_root.clone();
        let secret = secret.clone();
        let vaapi_device = vaapi_device.clone();
        let vips_bin = vips_bin.clone();
        let ffmpeg = ffmpeg.clone();
        let ffprobe = ffprobe.clone();
        let thumb_size = cfg.thumb_size;
        let quality = cfg.quality;

        handles.push(thread::spawn(move || {
            for mut req in server.incoming_requests() {
                let raw_url = req.url().to_string();
                let path_only = raw_url.split('?').next().unwrap_or(&raw_url);

                if req.method() == &Method::Get && path_only == "/health" {
                    let (cached, cache_bytes) = cache.stats();
                    let body = serde_json::to_string(&HealthResponse {
                        ok: true,
                        cached,
                        cache_bytes,
                        hmac_enabled: !secret.is_empty(),
                    })
                    .unwrap();
                    let _ = req.respond(json_response(200, body));
                    continue;
                }

                if req.method() == &Method::Get && path_only.starts_with("/vinfo/") {
                    let rest = &path_only[7..];
                    let mut parts = rest.split('/');
                    let b64 = parts.next().unwrap_or("");
                    let sig = parts.next().unwrap_or("");
                    if b64.is_empty() || sig.is_empty() || parts.next().is_some() {
                        let _ = req.respond(json_response(400, r#"{"error":"bad path"}"#.to_string()));
                        continue;
                    }
                    if !hmac_sig::verify_hex(&secret, b64.as_bytes(), sig) {
                        let _ = req.respond(json_response(403, r#"{"error":"invalid signature"}"#.to_string()));
                        continue;
                    }
                    let decoded = match URL_SAFE_NO_PAD.decode(b64) {
                        Ok(d) => d,
                        Err(_) => {
                            let _ = req.respond(json_response(400, r#"{"error":"bad encoding"}"#.to_string()));
                            continue;
                        }
                    };
                    let payload: SignedPayload = match serde_json::from_slice(&decoded) {
                        Ok(p) => p,
                        Err(_) => {
                            let _ = req.respond(json_response(400, r#"{"error":"bad payload"}"#.to_string()));
                            continue;
                        }
                    };
                    if payload.e < now_unix() {
                        let _ = req.respond(json_response(403, r#"{"error":"expired"}"#.to_string()));
                        continue;
                    }
                    let key = (payload.i, payload.m);
                    let info = if let Some(cached_info) = vinfo_cache.get(key) {
                        cached_info
                    } else {
                        let full_path = canon_root.join(&payload.p);
                        let canon = match fs::canonicalize(&full_path) {
                            Ok(c) if c.starts_with(&canon_root) && c.is_file() => c,
                            _ => {
                                let _ = req.respond(json_response(404, r#"{"error":"not found"}"#.to_string()));
                                continue;
                            }
                        };
                        match probe_video_info(&ffprobe, &canon) {
                            Some(vi) => {
                                vinfo_cache.insert(key, vi.clone());
                                vi
                            }
                            None => {
                                let _ = req.respond(json_response(404, r#"{"error":"probe failed"}"#.to_string()));
                                continue;
                            }
                        }
                    };
                    let body = serde_json::to_string(&info).unwrap();
                    let ct = Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap();
                    let cc = Header::from_bytes(&b"Cache-Control"[..], &b"private, max-age=3600"[..]).unwrap();
                    let _ = req.respond(
                        Response::from_string(body)
                            .with_status_code(StatusCode(200))
                            .with_header(ct)
                            .with_header(cc),
                    );
                    continue;
                }

                if req.method() == &Method::Get && path_only.starts_with("/v/") {
                    let rest = &path_only[3..];
                    let mut parts = rest.split('/');
                    let b64 = parts.next().unwrap_or("");
                    let sig = parts.next().unwrap_or("");
                    if b64.is_empty() || sig.is_empty() || parts.next().is_some() {
                        let _ = req.respond(json_response(400, r#"{"error":"bad path"}"#.to_string()));
                        continue;
                    }
                    if !hmac_sig::verify_hex(&secret, b64.as_bytes(), sig) {
                        let _ = req.respond(json_response(403, r#"{"error":"invalid signature"}"#.to_string()));
                        continue;
                    }
                    let decoded = match URL_SAFE_NO_PAD.decode(b64) {
                        Ok(d) => d,
                        Err(_) => {
                            let _ = req.respond(json_response(400, r#"{"error":"bad encoding"}"#.to_string()));
                            continue;
                        }
                    };
                    let payload: SignedPayload = match serde_json::from_slice(&decoded) {
                        Ok(p) => p,
                        Err(_) => {
                            let _ = req.respond(json_response(400, r#"{"error":"bad payload"}"#.to_string()));
                            continue;
                        }
                    };
                    if payload.e < now_unix() {
                        let _ = req.respond(json_response(403, r#"{"error":"expired"}"#.to_string()));
                        continue;
                    }
                    let full_path = canon_root.join(&payload.p);
                    let canon = match fs::canonicalize(&full_path) {
                        Ok(c) if c.starts_with(&canon_root) && c.is_file() => c,
                        _ => {
                            let _ = req.respond(json_response(404, r#"{"error":"not found"}"#.to_string()));
                            continue;
                        }
                    };
                    let key = (payload.i, payload.m);
                    let start_sec = parse_query_ss(&raw_url);
                    let req_q = parse_query_quality(&raw_url);
                    let stream_sem_t = stream_sem.clone();
                    let vinfo_cache_t = vinfo_cache.clone();
                    let ffprobe_t = ffprobe.clone();
                    let ffmpeg_t = ffmpeg.clone();
                    let vaapi_t = vaapi_device.clone();
                    thread::spawn(move || {
                        let permit = stream_sem_t.acquire_owned();
                        let info = vinfo_cache_t.get(key).or_else(|| {
                            let vi = probe_video_info(&ffprobe_t, &canon)?;
                            vinfo_cache_t.insert(key, vi.clone());
                            Some(vi)
                        });
                        match spawn_video_stream(&ffmpeg_t, &vaapi_t, &canon, start_sec, req_q, info.as_ref()) {
                            Some(mut reader) => {
                                reader._permit = Some(permit);
                                let headers = vec![
                                    Header::from_bytes(&b"Content-Type"[..], &b"video/mp4"[..]).unwrap(),
                                    Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]).unwrap(),
                                ];
                                let resp = Response::new(StatusCode(200), headers, reader, None, None);
                                let _ = req.respond(resp);
                            }
                            None => {
                                drop(permit);
                                let _ = req.respond(json_response(500, r#"{"error":"transcode failed"}"#.to_string()));
                            }
                        }
                    });
                    continue;
                }

                if req.method() == &Method::Get && path_only.starts_with("/i/") {
                    let rest = &path_only[3..];
                    let mut parts = rest.split('/');
                    let b64 = parts.next().unwrap_or("");
                    let sig = parts.next().unwrap_or("");
                    if b64.is_empty() || sig.is_empty() || parts.next().is_some() {
                        let _ = req.respond(json_response(400, r#"{"error":"bad path"}"#.to_string()));
                        continue;
                    }
                    if !hmac_sig::verify_hex(&secret, b64.as_bytes(), sig) {
                        let _ = req.respond(json_response(403, r#"{"error":"invalid signature"}"#.to_string()));
                        continue;
                    }
                    let decoded = match URL_SAFE_NO_PAD.decode(b64) {
                        Ok(d) => d,
                        Err(_) => {
                            let _ = req.respond(json_response(400, r#"{"error":"bad encoding"}"#.to_string()));
                            continue;
                        }
                    };
                    let payload: SignedPayload = match serde_json::from_slice(&decoded) {
                        Ok(p) => p,
                        Err(_) => {
                            let _ = req.respond(json_response(400, r#"{"error":"bad payload"}"#.to_string()));
                            continue;
                        }
                    };
                    if payload.e < now_unix() {
                        let _ = req.respond(json_response(403, r#"{"error":"expired"}"#.to_string()));
                        continue;
                    }
                    let max_dim = parse_query_w(&raw_url);
                    let full_path = canon_root.join(&payload.p);
                    match get_or_generate_view_jpeg(
                        payload.i,
                        payload.m,
                        &full_path,
                        &payload.t,
                        max_dim,
                        &canon_root,
                        vips_bin.as_deref(),
                        &cache,
                        &flight,
                    ) {
                        Some(bytes) => {
                            let _ = req.respond(jpeg_response(bytes));
                        }
                        None => {
                            let _ = req.respond(json_response(404, r#"{"error":"not found"}"#.to_string()));
                        }
                    }
                    continue;
                }

                if req.method() == &Method::Get && path_only.starts_with("/t/") {
                    let rest = &path_only[3..];
                    let mut parts = rest.split('/');
                    let b64 = parts.next().unwrap_or("");
                    let sig = parts.next().unwrap_or("");
                    if b64.is_empty() || sig.is_empty() || parts.next().is_some() {
                        let _ = req.respond(json_response(400, r#"{"error":"bad path"}"#.to_string()));
                        continue;
                    }
                    if !hmac_sig::verify_hex(&secret, b64.as_bytes(), sig) {
                        let _ = req.respond(json_response(403, r#"{"error":"invalid signature"}"#.to_string()));
                        continue;
                    }
                    let decoded = match URL_SAFE_NO_PAD.decode(b64) {
                        Ok(d) => d,
                        Err(_) => {
                            let _ = req.respond(json_response(400, r#"{"error":"bad encoding"}"#.to_string()));
                            continue;
                        }
                    };
                    let payload: SignedPayload = match serde_json::from_slice(&decoded) {
                        Ok(p) => p,
                        Err(_) => {
                            let _ = req.respond(json_response(400, r#"{"error":"bad payload"}"#.to_string()));
                            continue;
                        }
                    };
                    if payload.e < now_unix() {
                        let _ = req.respond(json_response(403, r#"{"error":"expired"}"#.to_string()));
                        continue;
                    }
                    let full_path = canon_root.join(&payload.p);
                    match get_or_generate_jpeg(
                        payload.i,
                        payload.m,
                        &full_path,
                        &payload.t,
                        &canon_root,
                        &ffmpeg,
                        vips_bin.as_deref(),
                        &cache,
                        &flight,
                        &video_sem,
                        thumb_size,
                        quality,
                    ) {
                        Some(bytes) => {
                            let _ = req.respond(jpeg_response(bytes));
                        }
                        None => {
                            let _ = req.respond(json_response(404, r#"{"error":"not found"}"#.to_string()));
                        }
                    }
                    continue;
                }

                if req.method() == &Method::Post && path_only == "/prewarm" {
                    let mut raw = Vec::new();
                    if req.as_reader().take(2 * 1024 * 1024).read_to_end(&mut raw).is_err() {
                        let _ = req.respond(json_response(400, r#"{"error":"read failed"}"#.to_string()));
                        continue;
                    }
                    let batch: BatchRequest = match serde_json::from_slice(&raw) {
                        Ok(b) => b,
                        Err(_) => {
                            let _ = req.respond(json_response(400, r#"{"error":"invalid json"}"#.to_string()));
                            continue;
                        }
                    };
                    let uncached: Vec<BatchItem> = batch
                        .items
                        .into_iter()
                        .filter(|item| cache.get((item.id, item.mtime, 0)).is_none())
                        .collect();
                    let uncached_look: Vec<BatchItem> = batch
                        .lookahead
                        .into_iter()
                        .filter(|item| cache.get((item.id, item.mtime, 0)).is_none())
                        .collect();
                    let queued = uncached.len() + uncached_look.len();
                    if queued > 0 {
                        let pool_bg = pool.clone();
                        let cache_bg = cache.clone();
                        let flight_bg = flight.clone();
                        let video_sem_bg = video_sem.clone();
                        let canon_root_bg = canon_root.clone();
                        let ffmpeg_bg = ffmpeg.clone();
                        let vips_bg = vips_bin.clone();
                        pool_bg.spawn(move || {
                            uncached.par_iter().for_each(|item| {
                                let _ = get_or_generate_jpeg(
                                    item.id,
                                    item.mtime,
                                    Path::new(&item.path),
                                    &item.mime,
                                    &canon_root_bg,
                                    &ffmpeg_bg,
                                    vips_bg.as_deref(),
                                    &cache_bg,
                                    &flight_bg,
                                    &video_sem_bg,
                                    thumb_size,
                                    quality,
                                );
                            });
                            uncached_look.par_iter().for_each(|item| {
                                let _ = get_or_generate_jpeg(
                                    item.id,
                                    item.mtime,
                                    Path::new(&item.path),
                                    &item.mime,
                                    &canon_root_bg,
                                    &ffmpeg_bg,
                                    vips_bg.as_deref(),
                                    &cache_bg,
                                    &flight_bg,
                                    &video_sem_bg,
                                    thumb_size,
                                    quality,
                                );
                            });
                        });
                    }
                    let _ = req.respond(json_response(202, format!(r#"{{"queued":{queued}}}"#)));
                    continue;
                }

                if req.method() == &Method::Post && path_only == "/batch" {
                    let mut raw = Vec::new();
                    if req.as_reader().take(2 * 1024 * 1024).read_to_end(&mut raw).is_err() {
                        let _ = req.respond(json_response(400, r#"{"error":"read failed"}"#.to_string()));
                        continue;
                    }
                    let batch: BatchRequest = match serde_json::from_slice(&raw) {
                        Ok(b) => b,
                        Err(_) => {
                            let _ = req.respond(json_response(400, r#"{"error":"invalid json"}"#.to_string()));
                            continue;
                        }
                    };
                    let thumbs: HashMap<String, String> = pool.install(|| {
                        batch
                            .items
                            .par_iter()
                            .filter_map(|item| {
                                let bytes = get_or_generate_jpeg(
                                    item.id,
                                    item.mtime,
                                    Path::new(&item.path),
                                    &item.mime,
                                    &canon_root,
                                    &ffmpeg,
                                    vips_bin.as_deref(),
                                    &cache,
                                    &flight,
                                    &video_sem,
                                    thumb_size,
                                    quality,
                                )?;
                                let mut url =
                                    String::with_capacity(23 + (bytes.len() * 4) / 3 + 4);
                                url.push_str("data:image/jpeg;base64,");
                                BASE64.encode_string(bytes.as_ref(), &mut url);
                                Some((item.id.to_string(), url))
                            })
                            .collect()
                    });
                    let body = serde_json::to_string(&BatchResponse { thumbs }).unwrap();
                    let _ = req.respond(json_response(200, body));
                    continue;
                }

                let _ = req.respond(json_response(404, r#"{"error":"not found"}"#.to_string()));
            }
        }));
    }

    for h in handles {
        let _ = h.join();
    }
}
