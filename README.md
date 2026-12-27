# Nextcloud Mosaic (`mosaic` + `mosaic-thumbd`)

A fast, zero-config mosaic photo & video gallery for **Nextcloud 34–35**, backed by a tiny static pure-Rust daemon (**`mosaic-thumbd`**).

No external library setup, no Docker stack, no disk-hungry preview generation — open **Mosaic** in Nextcloud and instantly browse every photo and video on your server (newest first).

## Features

- **Zero-config all-media timeline**: instantly shows all images and videos across your Nextcloud storage, newest first (toggleable to *upload date*), with live filename/folder search, `All / Photos / Videos` filter, and `S / M / L` tile sizes (saved per browser).
- **Ultra-fast Rust daemon (`mosaic-thumbd`)**:
  - Zero-copy EXIF APP1 embedded thumbnail extraction (reads only the first 128 KB).
  - SIMD resizing (`fast_image_resize`) + optional `libvips` JSON-stdin support (HEIC/HEIF/UHDR/ICC/EXIF).
  - Bounded RAM LRU cache (`400 MB` default, zero SSD wear).
  - **Singleflight** request deduplication + non-blocking `POST /prewarm` with next-page lookahead.
  - Direct **HMAC-SHA256 signed URLs** proxied straight through Apache/Nginx — bypasses PHP-FPM and base64 overhead completely.
- **Smooth 2-layer cross-fade image viewer (`2560px`)**: opens with the cached thumbnail immediately (`0 ms`), then cross-fades cleanly into a crisp screen-sized `2560px` JPEG (original file preserved for downloads and 1:1 zoom).
- **YouTube-style Intel VA-API video player**:
  - Defaults to **`480p`** for instant startup, with dynamic quality selector (`480p / 720p / 1080p / 1440p / Original`) capped to each video's actual resolution.
  - Handles portrait phone rotation accurately (`scale_vaapi` + `transpose_vaapi`).
  - Seek anywhere on the timeline (`?ss=&q=`) with hover timestamp preview, 1-second GOP (`-g 30 -bf 0 -flush_packets 1`), zero orphan `ffmpeg` processes on close/step.
  - Auto-hides controls and cursor after **2 seconds** of mouse inactivity.
  - Automatic fallback when a browser cannot play HEVC/H.265 natively.
- **Nextcloud Files integration**:
  - Pins a permanent **Mosaic** shortcut button into Nextcloud's top header bar.
  - Automatically replaces the built-in viewer for images/videos inside **Nextcloud Files** (while leaving PDF/text viewers untouched).
  - **Preserves Nextcloud Files' active sort order** when stepping left/right through a folder.
- **Privacy blur / hide mode**:
  - Hover eye icon (`👁` / `🙈`) flags any photo or video per user in Nextcloud's database (`oc_preferences`, synced across devices).
  - Top-bar toggle (`Hidden: off/on`) always resets to **OFF** on every page load, view click, and back/forward navigation.
  - Flagged items are blurred, non-clickable, and automatically skipped when stepping in the lightbox while `Hidden` is OFF.
- **Automatic language detection (`hu` / `en`)**: automatically displays Hungarian when Nextcloud (or visitor `Accept-Language` on public shares) is set to Hungarian, and English for every other language.
- **Standalone public share viewer (`/apps/mosaic/s/{token}`)**:
  - One-click **Public Share** button creates or reuses a Nextcloud link share and copies `/apps/mosaic/s/{token}` to clipboard.
  - Opens without login in the same dark fullscreen UI with OpenGraph (`og:image`) previews, centered Play icon + poster, YouTube-style quality/seek controls, and HTTP `206` Range streaming for downloads/raw playback.

## Architecture

```
Browser (HTTP/2)
  ├── /apps/mosaic/*            ──▶ Nextcloud (PHP-FPM)  [UI, auth, filecache query, HMAC signing, sharing]
  ├── /mosaic-thumb/<b64>/<sig> ──▶ Apache/Nginx ProxyPass ──▶ mosaic-thumbd (Rust :47799)  [280px RAM cache]
  ├── /mosaic-img/<b64>/<sig>   ──▶ Apache/Nginx ProxyPass ──▶ mosaic-thumbd (Rust :47799)  [2560px RAM cache]
  ├── /mosaic-video-info/...    ──▶ Apache/Nginx ProxyPass ──▶ mosaic-thumbd (Rust :47799)  [ffprobe cache]
  └── /mosaic-video/...?ss=&q=  ──▶ Apache/Nginx ProxyPass ──▶ mosaic-thumbd (Rust :47799)  [Intel VA-API ffmpeg]
```

## Real-World Benchmarks (Intel i5-7500T, 4 cores, 8 GB RAM)

| Operation | Result |
|---|---|
| 60 thumbnails batch (cold / warm RAM) | `624 ms` / `3.9 ms` |
| Direct signed JPEG via Apache (`280px`, 0 PHP) | `1.48 ms` (cold) |
| Video frame thumb (nplayer-style `-skip_frame nokey`) | `318 ms` (cold) / `0.56 ms` (warm) |
| `6.34 MB` photo → `2560px` viewer JPEG | `1.22 MB` (`5.3×` smaller), `310 ms` cold / `42 ms` warm |
| `4K` rotated HEVC → `480×854` H.264 (zero-copy VA-API) | `983 ms` (`4.8×` realtime, low CPU) |
| `4K` rotated HEVC → `1080×1920` H.264 (seek `ss=12.5`) | `566 ms` |

## Requirements

- **Nextcloud** 34–35, **PHP** 8.3+ (`exif`, `curl`, `imagick` optional for HEIC raw fallback)
- **Apache2** (`mod_proxy`, `mod_proxy_http`, `mod_headers`, `mod_rewrite`) or **Nginx**
- **`ffmpeg`** + **`ffprobe`**
- For Intel iGPU hardware video transcoding (Ubuntu/Debian):
  ```bash
  sudo apt install intel-media-va-driver-non-free
  ```
  Ensure the web server user belongs to the `render` and `video` groups:
  ```bash
  sudo usermod -aG render,video www-data
  ```
- **Rust toolchain** (only needed on your build machine — cross-compiling a static `musl` binary lets you drop it onto any Linux server regardless of glibc version).

## Build `mosaic-thumbd` (Static Release Binary)

```bash
cd mosaic-thumbd
rustup target add x86_64-unknown-linux-musl
cargo build --release --target x86_64-unknown-linux-musl
```

Output: `mosaic-thumbd/target/x86_64-unknown-linux-musl/release/mosaic-thumbd` (~5 MB, statically linked).

## Install on Your Server

1. Copy the repository (or just the prebuilt binary + `nextcloud-app/` + `deploy/` + `install.sh`) to the server.
2. Run the installer:
   ```bash
   sudo ./install.sh \
     --nextcloud-dir /var/www/nextcloud \
     --data-dir /var/www/nextcloud/data \
     --php php
   ```
   *(Optional: pass `--vips-bin /path/to/vips-amd64` if you have a static `vips-preview` JSON CLI binary for extra-fast HEIC/UHDR handling.)*
3. Add the reverse-proxy snippet to your web server:
   - Apache2: [`deploy/apache-vhost.conf`](deploy/apache-vhost.conf)
   - Nginx: [`deploy/nginx-location.conf`](deploy/nginx-location.conf)
4. Test and reload:
   ```bash
   sudo apache2ctl configtest && sudo systemctl reload apache2
   # or: sudo nginx -t && sudo systemctl reload nginx
   ```
5. Verify the daemon:
   ```bash
   curl http://127.0.0.1:47799/health
   ```

## Optional Nextcloud `config.php` Keys

Defaults work out of the box. Override only if you changed the daemon port or secret path:

```php
'mosaic.thumbd_url' => 'http://127.0.0.1:47799',
'mosaic.secret_file' => '/etc/mosaic-thumbd.secret',
```

## Keyboard Shortcuts (Lightbox & Public Share)

| Key | Action |
|---|---|
| `←` / `→` | Previous / next photo or video |
| `Esc` | Close lightbox |
| `S` | Create / copy public share link |
| `Space` / `K` | Play / pause video |
| `J` / `L` | Seek `-5s` / `+5s` |
| `M` | Mute / unmute |
| `F` | Toggle fullscreen |

## CLI Options for `mosaic-thumbd`

```
--bind 127.0.0.1:47799          Bind address
--root /var/www/nextcloud/data  Canonical root directory (path-traversal guard)
--secret-file PATH              Path to shared HMAC-SHA256 secret file
--vaapi-device /dev/dri/renderD128
--ffmpeg /usr/bin/ffmpeg
--ffprobe /usr/bin/ffprobe
--vips-bin PATH                 Optional static vips-preview binary
--cache-mb 400                  Bounded RAM LRU cache size in MB
--threads 8                     Rayon worker thread count
--thumb-size 280                Grid thumbnail max dimension (px)
--quality 66                    Grid thumbnail JPEG quality
```

## License

[MIT](LICENSE)
