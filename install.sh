#!/bin/sh
# Run with a user authorized to use Docker (sudo on many Synology systems).
set -eu
cd "$(dirname "$0")"
if [ ! -f .env ]; then
    (umask 077; cp .env.example .env)
    echo "Created .env. Edit it with your network settings and secrets, then rerun."
    exit 0
fi
# Read only non-secret, unquoted configuration values; never source .env.
value() { awk -v key="$1" 'index($0,key "=")==1 {sub("^[^=]*=",""); sub(/\r$/,""); print; exit}' .env; }
die() { echo "ERROR: $*" >&2; exit 1; }
docker compose version >/dev/null || die "Docker Compose v2 required"
docker compose --profile camera config --quiet
if grep -q 'REPLACE_ME' .env; then die "Replace both secret placeholders in .env"; fi
project_ip=$(value CAMERA_IP)
[ -n "$project_ip" ] || die "CAMERA_IP required"
[ "$(value PRINTER_IP)" != "$project_ip" ] || die "Printer and virtual camera need different IPs"
case "${1:-bootstrap}" in
bootstrap)
    docker compose pull snapmaker-rtsp onvif-control
    docker compose build snapmaker-cam-encoder
    docker compose up -d --no-build snapmaker-cam-keepalive snapmaker-rtsp snapmaker-cam-encoder onvif-control
    echo "Open the admin UI, create the active stream, and set STREAM_ID in .env."
    echo "Then run ./install.sh start"
    ;;
start)
    stream_id=$(value STREAM_ID)
    printf '%s\n' "$stream_id" | grep -Eq '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$' || die "Set STREAM_ID to the stream UUID from the admin UI"
    control=$(docker compose ps -q onvif-control)
    [ -n "$control" ] || die "Run bootstrap first"
    expected=$(cat patches/upstream.sha256)
    actual=$(docker compose exec -T onvif-control node -e 'const fs=require("fs"),c=require("crypto"); console.log(c.createHash("sha256").update(fs.readFileSync("/app/apps/backend/dist/modules/onvif/routes.js","utf8").replace(/\r\n/g,"\n").trimEnd()).digest("hex"))')
    [ "$actual" = "$expected" ] || die "Upstream routes.js differs from the tested version. Do not mount this patch onto an unknown image; select a compatible BRIDGE_IMAGE and bootstrap."
    # Guard against the mutable tag now pointing to a different image.
    control_image=$(docker inspect --format '{{.Image}}' "$control")
    image_ref=$(value BRIDGE_IMAGE)
    image_ref=${image_ref:-ghcr.io/itsh-neumeier/ubirstp2onvif:latest}
    current_image=$(docker image inspect --format '{{.Id}}' "$image_ref")
    [ "$control_image" = "$current_image" ] || die "BRIDGE_IMAGE changed since bootstrap"
    lan=$(value LAN_NETWORK); lan=${lan:-snapmaker-u1-protect-lan}
    subnet=$(value LAN_SUBNET); gateway=$(value LAN_GATEWAY); parent=$(value LAN_PARENT)
    [ -n "$subnet" ] && [ -n "$gateway" ] && [ -n "$parent" ] || die "LAN_SUBNET, LAN_GATEWAY and LAN_PARENT required"
    if docker network inspect "$lan" >/dev/null 2>&1; then
        actual_net=$(docker network inspect --format '{{.Driver}} {{(index .IPAM.Config 0).Subnet}} {{(index .IPAM.Config 0).Gateway}} {{index .Options "parent"}}' "$lan")
        [ "$actual_net" = "macvlan $subnet $gateway $parent" ] || die "Existing LAN network differs from .env; choose another network name or correct settings"
    else
        docker network create --driver macvlan --subnet "$subnet" --gateway "$gateway" -o "parent=$parent" "$lan"
    fi
    docker compose --profile camera pull go2rtc onvif-proxy
    docker compose --profile camera up -d --no-build --pull never camera-snapmaker-u1 go2rtc onvif-proxy
    echo "Camera started. From another LAN device, test rtsp://$project_ip:8554/camera"
    echo "Then adopt $project_ip in UniFi Protect."
    ;;
status)
    docker compose --profile camera ps
    ;;
stop)
    docker compose --profile camera stop
    ;;
*)
    die "Usage: $0 [bootstrap|start|status|stop]"
    ;;
esac
