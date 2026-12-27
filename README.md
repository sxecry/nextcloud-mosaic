# Nextcloud Mosaic

A fast mosaic photo and video gallery for **Nextcloud 34–35**. It has two parts:

- **`mosaic`** – the Nextcloud app: timeline, viewer, sharing, Files integration
- **`mosaic-thumbd`** – a small static Rust daemon that makes thumbnails, viewer images and video streams

Open **Mosaic** and every photo and video in your storage is there, newest first. There are no libraries to configure, no Docker stack, and no previews written to disk.

**Contents:** [Features](#features) · [Architecture](#architecture) · [Performance](#performance) · [Requirements](#requirements) · [Installation](#installation) · [Upgrading](#upgrading) · [Configuration](#configuration) · [Keyboard shortcuts](#keyboard-shortcuts) · [Security notes](#security-notes) · [License](#license)

## Features

### Timeline

- All images and videos in one endless grid, sorted by file date or by upload date
- Case-insensitive filename and folder search
- `All / Photos / Videos` filter and `S / M / L` tile sizes
- Keeps loading during fast scrolling, and retries by itself after a network error

### Image viewer

- Opens instantly with the cached thumbnail, then cross-fades to a sharp 2560px JPEG
- The original file stays available for download
- HEIC and AVIF support, and very large images (tested up to 192 MP)

### Video player

- Starts at `480p`, with `720p / 1080p / 1440p / Original` offered up to the video's own resolution
- Hardware transcoding on Intel GPUs (VA-API), including rotated phone videos
- Seek anywhere on the timeline, with a timestamp preview on hover
- Switches to transcoding when the browser cannot play the original, for example HEVC

### Nextcloud Files integration

- Adds a **Mosaic** button to the top bar
- Replaces the built-in viewer for images and videos; PDF and text files still open as before
- Stepping through a folder follows the sort order used in Files

### Hidden items

- Flag any photo or video with the eye icon (👁 / 🙈). The list is stored per user and synced across devices
- Flagged items are blurred in Mosaic and in the Files list, grid view and recommendations
- They are skipped when stepping, and open only when clicked directly
- The `Hidden` switch in the toolbar reveals them, and turns itself off again on every page load

### Public sharing

- One click creates or reuses a Nextcloud link share and copies the `/apps/mosaic/s/{token}` address
- Visitors get the same dark viewer without logging in, with link previews (OpenGraph) and resumable downloads
- Clicking a photo there zooms into the original file

### Language

- Hungarian if Nextcloud or the visitor's browser is set to Hungarian, otherwise English

## Architecture

```
Browser
  ├── /apps/mosaic/*        → Nextcloud (PHP-FPM)   UI, login, file list, URL signing, sharing
  │
  └── through the Apache/Nginx proxy, without PHP:
      ├── /mosaic-thumb/*       → mosaic-thumbd     grid thumbnails (280px, RAM cache)
      ├── /mosaic-img/*         → mosaic-thumbd     viewer images (2560px, RAM cache)
      ├── /mosaic-video-info/*  → mosaic-thumbd     video metadata (ffprobe)
      └── /mosaic-video/*       → mosaic-thumbd     video streams (ffmpeg, VA-API)
```

How the daemon stays fast and stable:

- **Signed URLs:** Nextcloud signs each media URL with HMAC-SHA256, so images are served without touching PHP. URLs stay the same for 12 hours, which keeps the browser cache useful.
- **Cheap decoding:** it uses the thumbnail embedded in the photo when there is one, scales large JPEGs while decoding, and resizes with SIMD.
- **Priorities:** cached images are never blocked by running decodes, visible items overtake prefetching, and identical requests share one job.
- **Limits:** the cache and parallel decodes each have a fixed RAM budget, and a broken file cannot take the daemon down.
- **Fallback:** if the daemon cannot decode a file, the request goes to Nextcloud's own preview.

## Performance

Measured on a home server: Intel i5-7500T (4 cores), 8 GB RAM, about 12,500 media files.

| Operation | Time |
|---|---|
| Grid thumbnail through Apache, cached | `0.3 ms` |
| Viewer image (2560px), first request / cached | `340 ms` / `2 ms` |
| Timeline page of 72 items | `110 ms` |
| Folder with 1,530 media files | `65 ms` |
| Video stream, first byte after seeking (VA-API) | `370–660 ms` |
| Video thumbnail, first request / cached ¹ | `318 ms` / `0.56 ms` |
| 60 thumbnails in one batch, first request / cached ¹ | `624 ms` / `3.9 ms` |

¹ Measured with version 1.0.

## Requirements

- **Nextcloud** 34–35 with **PHP** 8.3+ (`curl`, `exif`, `sodium`; `imagick` is optional, for HEIC fallback)
- **Apache** (`proxy`, `proxy_http`, `headers`, `rewrite` modules) or **Nginx**
- **`ffmpeg`** and **`ffprobe`**
- **Rust toolchain**, only on the machine where you build the daemon

For Intel hardware transcoding on Ubuntu/Debian, install the driver:

```bash
sudo apt install intel-media-va-driver-non-free
```

The daemon also needs the `render` and `video` groups. The installer's systemd service already sets them.

## Installation

### 1. Build the daemon

The result is a static binary of about 5 MB that runs on any x86-64 Linux server, whatever its glibc version.

```bash
cd mosaic-thumbd
rustup target add x86_64-unknown-linux-musl
cargo build --release --target x86_64-unknown-linux-musl
cd ..
```

### 2. Run the installer on the server

Copy the repository to the server, including the built binary, then run:

```bash
sudo ./install.sh \
  --nextcloud-dir /var/www/nextcloud \
  --data-dir /var/www/nextcloud/data
```

It creates the signing secret, installs the daemon as a systemd service, then installs and enables the app. Common extra options:

| Option | Purpose |
|---|---|
| `--binary PATH` | Use a binary from another location |
| `--php BIN` | PHP command to use for `occ` |
| `--web-user USER`, `--web-group GROUP` | If the web server does not run as `www-data` |
| `--vips-bin PATH` | Static `vips-preview` binary for faster HEIC and UltraHDR handling |

`./install.sh --help` lists all of them.

### 3. Set up the reverse proxy

Add the matching snippet to your Nextcloud site:

- Apache: [`deploy/apache-vhost.conf`](deploy/apache-vhost.conf)
- Nginx: [`deploy/nginx-location.conf`](deploy/nginx-location.conf)

Then test and reload the web server:

```bash
# Apache
sudo apache2ctl configtest && sudo systemctl reload apache2

# Nginx
sudo nginx -t && sudo systemctl reload nginx
```

### 4. Check the daemon

```bash
curl http://127.0.0.1:47799/health
```

## Upgrading

Build the new daemon and run `install.sh` again with the same options. Always update the app and the daemon together, because the URL format can change between versions.

The installer **replaces** the `apps/mosaic` directory, so back up any local changes first. If the app version changed, it also runs `occ upgrade`, which puts Nextcloud into maintenance mode for a short time.

Reload any open Mosaic or Files tabs afterwards.

## Configuration

### Nextcloud (`config.php`)

Only needed if you changed the daemon address or the secret path. The installer sets these for you when you use `--bind` or `--secret-file`.

```php
'mosaic.thumbd_url' => 'http://127.0.0.1:47799',
'mosaic.secret_file' => '/etc/mosaic-thumbd.secret',
```

### Daemon (`mosaic-thumbd`)

| Option | Default | Purpose |
|---|---|---|
| `--bind` | `127.0.0.1:47799` | Listening address |
| `--root` | `/var/www/nextcloud/data` | Data directory; nothing outside it is served |
| `--secret-file` | – | Shared HMAC secret |
| `--cache-mb` | `400` | RAM cache size (MB) |
| `--decode-mb` | `512` | RAM shared by parallel image decodes (MB) |
| `--threads` | `8` | Image worker threads |
| `--thumb-size` | `280` | Longest side of grid thumbnails (px) |
| `--quality` | `66` | JPEG quality of grid thumbnails |
| `--vaapi-device` | `/dev/dri/renderD128` | GPU used for transcoding |
| `--ffmpeg` | `/usr/bin/ffmpeg` | `ffmpeg` path |
| `--ffprobe` | `/usr/bin/ffprobe` | `ffprobe` path |
| `--vips-bin` | – | Optional `vips-preview` binary |

The systemd service caps the daemon's memory, including `ffmpeg`, at `cache + decode + 768` MB.

## Keyboard shortcuts

| Key | Action | Public share page |
|---|---|:---:|
| `←` / `→` | Previous / next item | |
| `Esc` | Close the viewer | |
| `S` | Create and copy a public link | |
| `Space` / `K` | Play / pause | ✓ |
| `J` / `L` | Back / forward 5 seconds | ✓ |
| `M` | Mute / unmute | ✓ |
| `F` | Fullscreen | ✓ |

## Security notes

- **Hiding is not access control.** It only blurs previews. File names stay visible, files can still be downloaded, and other apps show them normally.
- **Media URLs work without a login until they expire:** 24–36 hours for your own, 1–2 hours on public share pages. After you delete a share, media URLs already handed out keep working until then.
- **Public share pages do not reveal** your username or folder structure in media URLs.
- **Keep the daemon on `127.0.0.1`** and let the web server proxy to it.

## License

[MIT](LICENSE)
