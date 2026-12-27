#!/usr/bin/env bash
set -euo pipefail

NEXTCLOUD_DIR="/var/www/nextcloud"
DATA_DIR="/var/www/nextcloud/data"
PHP_BIN="php"
WEB_USER="www-data"
WEB_GROUP="www-data"
SECRET_FILE="/etc/mosaic-thumbd.secret"
BIND_ADDR="127.0.0.1:47799"
CACHE_MB="400"
DECODE_MB="512"
THREADS="8"
VIPS_BIN=""
BINARY=""
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --nextcloud-dir) NEXTCLOUD_DIR="$2"; shift 2 ;;
        --data-dir) DATA_DIR="$2"; shift 2 ;;
        --php) PHP_BIN="$2"; shift 2 ;;
        --web-user) WEB_USER="$2"; shift 2 ;;
        --web-group) WEB_GROUP="$2"; shift 2 ;;
        --secret-file) SECRET_FILE="$2"; shift 2 ;;
        --bind) BIND_ADDR="$2"; shift 2 ;;
        --cache-mb) CACHE_MB="$2"; shift 2 ;;
        --decode-mb) DECODE_MB="$2"; shift 2 ;;
        --threads) THREADS="$2"; shift 2 ;;
        --vips-bin) VIPS_BIN="$2"; shift 2 ;;
        --binary) BINARY="$2"; shift 2 ;;
        -h|--help)
            cat <<EOF
Usage: sudo ./install.sh [options]

Options:
  --nextcloud-dir PATH   Nextcloud installation path (default: /var/www/nextcloud)
  --data-dir PATH        Nextcloud data directory (default: /var/www/nextcloud/data)
  --php BIN              PHP CLI binary (default: php)
  --web-user USER        Web server user (default: www-data)
  --web-group GROUP      Web server group (default: www-data)
  --secret-file PATH     HMAC secret path (default: /etc/mosaic-thumbd.secret)
  --bind HOST:PORT       Daemon bind address (default: 127.0.0.1:47799)
  --cache-mb MB          RAM LRU cache size in MB (default: 400)
  --decode-mb MB         RAM budget shared by parallel image decodes (default: 512)
  --threads N            Image worker threads (default: 8)
  --vips-bin PATH        Optional static vips-preview binary path
  --binary PATH          Path to prebuilt mosaic-thumbd binary
EOF
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            exit 1
            ;;
    esac
done

if [[ $EUID -ne 0 ]]; then
    echo "Please run as root (sudo ./install.sh ...)." >&2
    exit 1
fi

if [[ -z "$BINARY" ]]; then
    if [[ -x "$SCRIPT_DIR/mosaic-thumbd/target/x86_64-unknown-linux-musl/release/mosaic-thumbd" ]]; then
        BINARY="$SCRIPT_DIR/mosaic-thumbd/target/x86_64-unknown-linux-musl/release/mosaic-thumbd"
    elif [[ -x "$SCRIPT_DIR/mosaic-thumbd/target/release/mosaic-thumbd" ]]; then
        BINARY="$SCRIPT_DIR/mosaic-thumbd/target/release/mosaic-thumbd"
    else
        echo "No prebuilt mosaic-thumbd binary found. Build it first or pass --binary PATH." >&2
        exit 1
    fi
fi

if [[ ! -f "$SECRET_FILE" ]]; then
    openssl rand -hex 32 > "$SECRET_FILE"
fi
chown root:"$WEB_GROUP" "$SECRET_FILE"
chmod 640 "$SECRET_FILE"

install -m 755 "$BINARY" /usr/local/bin/mosaic-thumbd

EXEC_START="/usr/local/bin/mosaic-thumbd --bind $BIND_ADDR --root $DATA_DIR --secret-file $SECRET_FILE --cache-mb $CACHE_MB --decode-mb $DECODE_MB --threads $THREADS"
if [[ -n "$VIPS_BIN" ]]; then
    EXEC_START="$EXEC_START --vips-bin $VIPS_BIN"
fi

# cache + decode budget + ffmpeg/vips helpers, which are charged to the same cgroup
MEMORY_MAX=$((CACHE_MB + DECODE_MB + 768))

cat > /etc/systemd/system/mosaic-thumbd.service <<EOF
[Unit]
Description=Nextcloud Mosaic Rust Media & Thumbnail Daemon
After=network.target

[Service]
Type=simple
User=$WEB_USER
Group=$WEB_GROUP
SupplementaryGroups=render video
ExecStart=$EXEC_START
Restart=always
RestartSec=2
MemoryMax=${MEMORY_MAX}M
OOMPolicy=continue

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable mosaic-thumbd
# "enable --now" would leave an already running old binary in place
systemctl restart mosaic-thumbd

rm -rf "$NEXTCLOUD_DIR/apps/mosaic"
cp -r "$SCRIPT_DIR/nextcloud-app/mosaic" "$NEXTCLOUD_DIR/apps/mosaic"
chown -R "$WEB_USER:$WEB_GROUP" "$NEXTCLOUD_DIR/apps/mosaic"

sudo -u "$WEB_USER" "$PHP_BIN" "$NEXTCLOUD_DIR/occ" app:enable mosaic
# A raised app version puts Nextcloud into "update required" state until the upgrade has run
if sudo -u "$WEB_USER" "$PHP_BIN" "$NEXTCLOUD_DIR/occ" status | grep -q 'needsDbUpgrade: true'; then
    sudo -u "$WEB_USER" "$PHP_BIN" "$NEXTCLOUD_DIR/occ" upgrade
fi

if [[ "$BIND_ADDR" != "127.0.0.1:47799" ]]; then
    sudo -u "$WEB_USER" "$PHP_BIN" "$NEXTCLOUD_DIR/occ" config:system:set mosaic.thumbd_url --value="http://$BIND_ADDR"
fi
if [[ "$SECRET_FILE" != "/etc/mosaic-thumbd.secret" ]]; then
    sudo -u "$WEB_USER" "$PHP_BIN" "$NEXTCLOUD_DIR/occ" config:system:set mosaic.secret_file --value="$SECRET_FILE"
fi

echo ""
echo "Installed! Add the reverse-proxy snippet from deploy/apache-vhost.conf"
echo "or deploy/nginx-location.conf to your web server config and reload it."
