mod cache;
mod exif_thumb;
mod hmac_sig;
mod imaging;
mod jobs;

use base64::engine::general_purpose::{STANDARD as BASE64, URL_SAFE_NO_PAD};
use base64::Engine;
use cache::RamCache;
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use imaging::{run_capture, Imaging};
use jobs::{Budget, Bytes, Lane, Priority, Scheduler, Waiter};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{self, Cursor, Read};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

const ACCEPTORS: usize = 8;
const VIDEO_THUMB_WORKERS: usize = 3;
const MAX_STREAMS: usize = 6;
const MAX_PROBES: usize = 4;

struct Config {
    bind: String,
    root: PathBuf,
    secret_file: Option<PathBuf>,
    vaapi_device: String,
    vips_bin: Option<PathBuf>,
    ffmpeg: String,
    ffprobe: String,
    cache_mb: usize,
    decode_mb: usize,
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
            decode_mb: 512,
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
            "--decode-mb" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<usize>() {
                    cfg.decode_mb = v.max(64);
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

struct Semaphore {
    active: Mutex<usize>,
    cvar: Condvar,
    max: usize,
}

struct Permit(Arc<Semaphore>);

impl Semaphore {
    fn new(max: usize) -> Arc<Self> {
        Arc::new(Self {
            active: Mutex::new(0),
            cvar: Condvar::new(),
            max,
        })
    }

    fn acquire(self: &Arc<Self>, timeout: Duration) -> Option<Permit> {
        let deadline = Instant::now() + timeout;
        let mut active = self.active.lock().unwrap();
        while *active >= self.max {
            let left = deadline.checked_duration_since(Instant::now())?;
            active = self.cvar.wait_timeout(active, left).unwrap().0;
        }
        *active += 1;
        Some(Permit(self.clone()))
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        *self.0.active.lock().unwrap() -= 1;
        self.0.cvar.notify_one();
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
    /// Path relative to the data root
    #[serde(default)]
    p: String,
    /// Same, encrypted: public share pages must not reveal the owner and the folder structure
    #[serde(default)]
    x: String,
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

fn query_param<'a>(raw_url: &'a str, name: &str) -> Option<&'a str> {
    raw_url
        .split_once('?')?
        .1
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v)
}

struct StreamingChildReader {
    prefix: Cursor<Vec<u8>>,
    stdout: ChildStdout,
    child: Child,
    _permit: Option<Permit>,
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
    let mut cmd = Command::new(ffprobe);
    cmd.args([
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
    .arg(path);
    let out = run_capture(&mut cmd, None, Duration::from_secs(15))?;
    let v: serde_json::Value = serde_json::from_slice(&out).ok()?;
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
    let sec = query_param(raw_url, "ss")?.parse::<f64>().ok()?;
    (sec.is_finite() && sec >= 0.0).then_some(sec)
}

fn parse_query_quality(raw_url: &str) -> Option<u32> {
    let q = query_param(raw_url, "q")?.parse().ok()?;
    [480, 720, 1080, 1440].contains(&q).then_some(q)
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).unwrap()
}

fn json_response(status: u16, body: String) -> Response<Cursor<Vec<u8>>> {
    Response::from_string(body)
        .with_status_code(StatusCode(status))
        .with_header(header("Content-Type", "application/json"))
}

fn respond_error(req: Request, status: u16, msg: &str) {
    let _ = req.respond(json_response(status, format!(r#"{{"error":"{msg}"}}"#)));
}

struct SharedBytes(Bytes);

impl AsRef<[u8]> for SharedBytes {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

fn respond_jpeg(req: Request, bytes: Bytes) {
    let len = bytes.len();
    let headers = vec![
        header("Content-Type", "image/jpeg"),
        header("Cache-Control", "private, max-age=86400, immutable"),
    ];
    let resp = Response::new(StatusCode(200), headers, Cursor::new(SharedBytes(bytes)), Some(len), None);
    let _ = req.respond(resp.with_chunked_threshold(usize::MAX));
}

/// `?fb=1` marks Nextcloud Files previews: whatever we cannot render goes back to Nextcloud's own
/// preview generator. The target is built from the signed id, never from request input.
fn fallback_location(id: u64, raw_url: &str) -> Option<String> {
    if query_param(raw_url, "fb") != Some("1") {
        return None;
    }
    let dim = |name| {
        query_param(raw_url, name)
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(256)
            .clamp(16, 4096)
    };
    Some(format!(
        "/core/preview?fileId={id}&x={}&y={}&a=1&mosaic_fb=1",
        dim("x"),
        dim("y")
    ))
}

fn respond_image(req: Request, result: Option<Bytes>, fallback: Option<String>) {
    match (result, fallback) {
        (Some(bytes), _) => respond_jpeg(req, bytes),
        (None, Some(location)) => {
            let resp = Response::empty(StatusCode(307))
                .with_header(header("Location", &location))
                .with_header(header("Cache-Control", "private, max-age=300"));
            let _ = req.respond(resp);
        }
        (None, None) => respond_error(req, 404, "not found"),
    }
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn decrypt_path(secret: &[u8], token: &str) -> Option<String> {
    let raw = URL_SAFE_NO_PAD.decode(token).ok()?;
    let (nonce, sealed) = raw.split_at_checked(12)?;
    let key = hmac_sig::hmac_sha256(secret, b"mosaic-path-v1");
    let plain = ChaCha20Poly1305::new((&key).into())
        .decrypt(Nonce::from_slice(nonce), sealed)
        .ok()?;
    String::from_utf8(plain).ok()
}

/// Validates `<base64 payload>/<hex hmac>` and returns the payload with a plain path.
fn verify_token(secret: &[u8], token: &str) -> Result<SignedPayload, (u16, &'static str)> {
    let (b64, sig) = token
        .split_once('/')
        .filter(|(b, s)| !b.is_empty() && !s.is_empty() && !s.contains('/'))
        .ok_or((400, "bad path"))?;
    if !hmac_sig::verify_hex(secret, b64.as_bytes(), sig) {
        return Err((403, "invalid signature"));
    }
    let decoded = URL_SAFE_NO_PAD.decode(b64).map_err(|_| (400, "bad encoding"))?;
    let mut payload: SignedPayload = serde_json::from_slice(&decoded).map_err(|_| (400, "bad payload"))?;
    if payload.e < now_unix() {
        return Err((403, "expired"));
    }
    if !payload.x.is_empty() {
        payload.p = decrypt_path(secret, &payload.x).ok_or((400, "bad payload"))?;
    }
    Ok(payload)
}

struct App {
    canon_root: PathBuf,
    secret: Vec<u8>,
    cache: Arc<RamCache>,
    sched: Arc<Scheduler>,
    imaging: Arc<Imaging>,
    vinfo_cache: VideoInfoCache,
    stream_sem: Arc<Semaphore>,
    probe_sem: Arc<Semaphore>,
    vaapi_device: String,
    ffmpeg: String,
    ffprobe: String,
}

impl App {
    /// Resolves a path and makes sure it is a regular file below the data root.
    fn resolve(&self, path: &Path) -> Option<PathBuf> {
        let canon = fs::canonicalize(self.canon_root.join(path)).ok()?;
        (canon.starts_with(&self.canon_root) && canon.is_file()).then_some(canon)
    }

    fn submit_thumb(self: &Arc<Self>, item: BatchItem, prio: Priority, waiter: Option<Waiter>) {
        let lane = if item.mime.starts_with("video/") { Lane::Video } else { Lane::Image };
        let app = self.clone();
        self.sched.submit((item.id, item.mtime, 0), lane, prio, waiter, move || {
            app.imaging.thumb(&app.resolve(Path::new(&item.path))?, &item.mime)
        });
    }

    fn video_info(&self, key: (u64, i64), canon: &Path) -> Option<VideoInfo> {
        if let Some(info) = self.vinfo_cache.get(key) {
            return Some(info);
        }
        let _permit = self.probe_sem.acquire(Duration::from_secs(15))?;
        let info = probe_video_info(&self.ffprobe, canon)?;
        self.vinfo_cache.insert(key, info.clone());
        Some(info)
    }

    fn handle(self: &Arc<Self>, mut req: Request) {
        let raw_url = req.url().to_string();
        let path = raw_url.split('?').next().unwrap_or(&raw_url).to_string();
        let is_get = req.method() == &Method::Get;
        let is_post = req.method() == &Method::Post;

        if is_get && path == "/health" {
            let (cached, cache_bytes) = self.cache.stats();
            let body = serde_json::to_string(&HealthResponse {
                ok: true,
                cached,
                cache_bytes,
                hmac_enabled: !self.secret.is_empty(),
            })
            .unwrap();
            let _ = req.respond(json_response(200, body));
            return;
        }

        if is_get {
            let route = ["/t/", "/i/", "/v/", "/vinfo/"]
                .into_iter()
                .find_map(|prefix| path.strip_prefix(prefix).map(|token| (prefix, token)));
            let Some((prefix, token)) = route else {
                return respond_error(req, 404, "not found");
            };
            let payload = match verify_token(&self.secret, token) {
                Ok(p) => p,
                Err((status, msg)) => return respond_error(req, status, msg),
            };
            return match prefix {
                "/t/" => self.serve_thumb(req, payload, &raw_url),
                "/i/" => self.serve_view(req, payload, &raw_url),
                "/v/" => self.serve_stream(req, payload, &raw_url),
                _ => self.serve_video_info(req, payload),
            };
        }

        if is_post && (path == "/prewarm" || path == "/batch") {
            let mut raw = Vec::new();
            if req.as_reader().take(2 * 1024 * 1024).read_to_end(&mut raw).is_err() {
                return respond_error(req, 400, "read failed");
            }
            let Ok(batch) = serde_json::from_slice::<BatchRequest>(&raw) else {
                return respond_error(req, 400, "invalid json");
            };
            return if path == "/prewarm" {
                self.serve_prewarm(req, batch)
            } else {
                let app = self.clone();
                thread::spawn(move || app.serve_batch(req, batch));
            };
        }

        respond_error(req, 404, "not found");
    }

    fn serve_thumb(self: &Arc<Self>, req: Request, payload: SignedPayload, raw_url: &str) {
        let fallback = fallback_location(payload.i, raw_url);
        if let Some(known) = self.sched.lookup((payload.i, payload.m, 0)) {
            return respond_image(req, known, fallback);
        }
        let item = BatchItem {
            id: payload.i,
            path: payload.p,
            mtime: payload.m,
            mime: payload.t,
        };
        // Thumbnails fit into the socket buffer, so the worker is not held up by slow clients
        let waiter: Waiter = Box::new(move |result| respond_image(req, result, fallback));
        self.submit_thumb(item, Priority::High, Some(waiter));
    }

    fn serve_view(self: &Arc<Self>, req: Request, payload: SignedPayload, raw_url: &str) {
        let fallback = fallback_location(payload.i, raw_url);
        let wanted = query_param(raw_url, "w").and_then(|v| v.parse().ok()).unwrap_or(2560u32);
        let max_dim = if wanted <= 1024 { 1024 } else { 2560 };
        let key = (payload.i, payload.m, max_dim);
        // Megabyte-sized bodies are written on their own thread: a slow client blocks nobody else
        let respond = move |result| {
            thread::spawn(move || respond_image(req, result, fallback));
        };
        if let Some(known) = self.sched.lookup(key) {
            return respond(known);
        }
        let app = self.clone();
        self.sched
            .submit(key, Lane::Image, Priority::High, Some(Box::new(respond)), move || {
                app.imaging
                    .view(&app.resolve(Path::new(&payload.p))?, &payload.t, max_dim)
            });
    }

    fn serve_video_info(self: &Arc<Self>, req: Request, payload: SignedPayload) {
        let app = self.clone();
        let key = (payload.i, payload.m);
        let respond = move |info: Option<VideoInfo>| match info {
            Some(info) => {
                let body = serde_json::to_string(&info).unwrap();
                let _ = req.respond(
                    json_response(200, body).with_header(header("Cache-Control", "private, max-age=3600")),
                );
            }
            None => respond_error(req, 404, "probe failed"),
        };
        if let Some(info) = self.vinfo_cache.get(key) {
            return respond(Some(info));
        }
        thread::spawn(move || {
            let info = app
                .resolve(Path::new(&payload.p))
                .and_then(|canon| app.video_info(key, &canon));
            respond(info);
        });
    }

    fn serve_stream(self: &Arc<Self>, req: Request, payload: SignedPayload, raw_url: &str) {
        let start_sec = parse_query_ss(raw_url);
        let quality = parse_query_quality(raw_url);
        let app = self.clone();
        thread::spawn(move || {
            let Some(canon) = app.resolve(Path::new(&payload.p)) else {
                return respond_error(req, 404, "not found");
            };
            let Some(permit) = app.stream_sem.acquire(Duration::from_secs(15)) else {
                return respond_error(req, 503, "too many streams");
            };
            let info = app.video_info((payload.i, payload.m), &canon);
            let stream = spawn_video_stream(&app.ffmpeg, &app.vaapi_device, &canon, start_sec, quality, info.as_ref());
            let Some(mut reader) = stream else {
                drop(permit);
                return respond_error(req, 500, "transcode failed");
            };
            reader._permit = Some(permit);
            let headers = vec![header("Content-Type", "video/mp4"), header("Cache-Control", "no-store")];
            let _ = req.respond(Response::new(StatusCode(200), headers, reader, None, None));
        });
    }

    fn serve_prewarm(self: &Arc<Self>, req: Request, batch: BatchRequest) {
        let mut queued = 0;
        for item in batch.items.into_iter().chain(batch.lookahead) {
            if self.sched.lookup((item.id, item.mtime, 0)).is_none() {
                self.submit_thumb(item, Priority::Low, None);
                queued += 1;
            }
        }
        let _ = req.respond(json_response(202, format!(r#"{{"queued":{queued}}}"#)));
    }

    fn serve_batch(self: &Arc<Self>, req: Request, batch: BatchRequest) {
        let (tx, rx) = mpsc::channel();
        for item in batch.items {
            let id = item.id;
            if let Some(known) = self.sched.lookup((item.id, item.mtime, 0)) {
                let _ = tx.send((id, known));
                continue;
            }
            let tx = tx.clone();
            let waiter: Waiter = Box::new(move |result| {
                let _ = tx.send((id, result));
            });
            self.submit_thumb(item, Priority::High, Some(waiter));
        }
        drop(tx);
        let thumbs = rx
            .into_iter()
            .filter_map(|(id, bytes)| {
                let bytes = bytes?;
                let mut url = String::with_capacity(27 + bytes.len() * 4 / 3);
                url.push_str("data:image/jpeg;base64,");
                BASE64.encode_string(bytes.as_ref(), &mut url);
                Some((id.to_string(), url))
            })
            .collect();
        let body = serde_json::to_string(&BatchResponse { thumbs }).unwrap();
        let _ = req.respond(json_response(200, body));
    }
}

/// tiny_http writes headers and body separately. On the proxy's keep-alive connections Nagle's
/// algorithm would then hold back every response for ~40 ms until the delayed ACK arrives.
/// Accepted sockets inherit TCP_NODELAY from the listener.
fn bind_server(addr: &str) -> Result<Server, Box<dyn std::error::Error + Send + Sync>> {
    let listener = TcpListener::bind(addr)?;
    socket2::SockRef::from(&listener).set_tcp_nodelay(true)?;
    Server::from_listener(listener, None)
}

fn main() {
    let cfg = parse_args();
    let canon_root = fs::canonicalize(&cfg.root).unwrap_or_else(|e| {
        eprintln!("Failed to canonicalize root {:?}: {}", cfg.root, e);
        std::process::exit(1);
    });

    let secret = match cfg.secret_file {
        Some(ref sf) => {
            let raw = fs::read_to_string(sf).unwrap_or_else(|e| {
                eprintln!("Failed to read secret file {:?}: {}", sf, e);
                std::process::exit(1);
            });
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                eprintln!("Secret file {:?} is empty", sf);
                std::process::exit(1);
            }
            trimmed.as_bytes().to_vec()
        }
        None => Vec::new(),
    };

    let server = Arc::new(bind_server(&cfg.bind).unwrap_or_else(|e| {
        eprintln!("Failed to bind {}: {}", cfg.bind, e);
        std::process::exit(1);
    }));

    eprintln!(
        "mosaic-thumbd listening on {} (root={:?}, cache={}MB, decode={}MB, threads={}, thumb={}px, q={}, hmac={})",
        cfg.bind,
        canon_root,
        cfg.cache_mb,
        cfg.decode_mb,
        cfg.threads,
        cfg.thumb_size,
        cfg.quality,
        !secret.is_empty()
    );

    let cache = Arc::new(RamCache::new(cfg.cache_mb * 1024 * 1024));
    let app = Arc::new(App {
        canon_root,
        secret,
        sched: Scheduler::start(cache.clone(), cfg.threads, VIDEO_THUMB_WORKERS),
        cache,
        imaging: Arc::new(Imaging {
            vips_bin: cfg.vips_bin.filter(|p| p.is_file()),
            ffmpeg: cfg.ffmpeg.clone(),
            budget: Budget::new(cfg.decode_mb * 1024 * 1024),
            thumb_size: cfg.thumb_size,
            quality: cfg.quality,
        }),
        vinfo_cache: VideoInfoCache::new(),
        stream_sem: Semaphore::new(MAX_STREAMS),
        probe_sem: Semaphore::new(MAX_PROBES),
        vaapi_device: cfg.vaapi_device,
        ffmpeg: cfg.ffmpeg,
        ffprobe: cfg.ffprobe,
    });

    let acceptors: Vec<_> = (0..ACCEPTORS)
        .map(|_| {
            let server = server.clone();
            let app = app.clone();
            thread::spawn(move || {
                for req in server.incoming_requests() {
                    app.handle(req);
                }
            })
        })
        .collect();
    for handle in acceptors {
        let _ = handle.join();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token(secret: &[u8], payload: &str) -> String {
        let b64 = URL_SAFE_NO_PAD.encode(payload);
        let sig: String = hmac_sig::hmac_sha256(secret, b64.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        format!("{b64}/{sig}")
    }

    #[test]
    fn plain_and_encrypted_paths_are_accepted() {
        let e = now_unix() + 60;
        let t = token(b"k", &format!(r#"{{"i":1,"m":2,"p":"u/files/a.jpg","t":"image/jpeg","e":{e}}}"#));
        assert_eq!(verify_token(b"k", &t).ok().unwrap().p, "u/files/a.jpg");

        let key = hmac_sig::hmac_sha256(b"k", b"mosaic-path-v1");
        let nonce = [7u8; 12];
        let mut raw = nonce.to_vec();
        raw.extend(
            ChaCha20Poly1305::new((&key).into())
                .encrypt(Nonce::from_slice(&nonce), b"u/files/b.jpg".as_ref())
                .unwrap(),
        );
        let x = URL_SAFE_NO_PAD.encode(raw);
        let t = token(b"k", &format!(r#"{{"i":1,"m":2,"x":"{x}","t":"image/jpeg","e":{e}}}"#));
        assert_eq!(verify_token(b"k", &t).ok().unwrap().p, "u/files/b.jpg");
    }

    #[test]
    fn forged_expired_and_malformed_tokens_are_rejected() {
        let t = token(b"k", r#"{"i":1,"m":2,"p":"a","t":"image/jpeg","e":1}"#);
        assert_eq!(verify_token(b"k", &t).err().unwrap(), (403, "expired"));
        assert_eq!(verify_token(b"other", &t).err().unwrap().0, 403);
        assert_eq!(verify_token(b"", &t).err().unwrap().0, 403);
        for bad in ["", "/", "a", "a/", "/b", "a/b/c"] {
            assert_eq!(verify_token(b"k", bad).err().unwrap().0, 400, "{bad}");
        }
    }

    #[test]
    fn keep_alive_responses_are_not_delayed() {
        use std::io::Write;
        let server = bind_server("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        thread::spawn(move || {
            for req in server.incoming_requests() {
                respond_jpeg(req, Arc::new(vec![b'x'; 10_000]));
            }
        });
        let mut conn = std::net::TcpStream::connect(addr).unwrap();
        let start = Instant::now();
        for _ in 0..20 {
            conn.write_all(b"GET / HTTP/1.1\r\nHost: a\r\n\r\n").unwrap();
            let mut got = Vec::new();
            let mut buf = [0u8; 16384];
            while !got.ends_with(&[b'x'; 10_000]) {
                let n = conn.read(&mut buf).unwrap();
                got.extend_from_slice(&buf[..n]);
            }
        }
        assert!(start.elapsed() < Duration::from_millis(400), "{:?}", start.elapsed());
    }

    #[test]
    fn fallback_uses_only_the_signed_id() {
        assert_eq!(fallback_location(9, "/t/a/b?x=64&y=64"), None);
        assert_eq!(
            fallback_location(9, "/t/a/b?fb=1&x=64&y=//evil&fileId=1").unwrap(),
            "/core/preview?fileId=9&x=64&y=256&a=1&mosaic_fb=1"
        );
    }
}
