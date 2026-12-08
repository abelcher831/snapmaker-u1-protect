# Snapmaker U1 → UniFi Protect

An independent, Docker-based bridge that presents the stock Snapmaker U1 built-in camera as an ONVIF camera to UniFi Protect. No custom printer firmware is required for the stock-firmware method used here.

**Status:** The original hand-configured deployment was successfully adopted by UniFi Protect on a UDM Pro, with a working live picture. This repository generalizes that deployment; the new installer and clean-room Docker deployment have not yet been tested on a fresh NAS. Treat this as an initial experimental release. Not affiliated with Snapmaker or Ubiquiti.

## What runs on your Docker host

```mermaid
flowchart TD
    A[Snapmaker U1]
    K[WebSocket keepalive] -->|Wake signal| A
    A -->|JPEG snapshots| E[FFmpeg H.264 encoder]
    E -->|RTSP| M[MediaMTX]
    M --> G[go2rtc]
    C[ONVIF control UI] -->|Shared database| W[Patched ONVIF worker]
    G --> P[UniFi Protect]
    W -->|SOAP and discovery| P
```

The virtual camera has its own LAN IP via Docker macvlan. An NGINX sidecar presents ONVIF on port 80, while go2rtc provides the video on port 8554. All services run on the NAS; the printer remains on stock firmware. The encoded stream is 1280 × 720, 5 fps, H.264, approximately 1 Mbps target bitrate, with no audio. This is a snapshot-based stream, not the printer's native video feed.

## Requirements

- Snapmaker U1 with working local stock-firmware webcam access.
- Linux Docker host with Docker Engine and Compose v2 (Synology Container Manager with SSH access is a good fit); host architecture must be supported by the selected images.
- A Protect console with third-party ONVIF camera support enabled.
- An unused static IP on the camera VLAN, excluded from the DHCP pool. Reserve it before starting.
- A wired Docker host interface or VLAN interface connected to that VLAN, with support for additional MAC addresses. Some Wi-Fi adapters, switches and virtual switches block macvlan.
- A stock printer camera WebSocket token; keep it private.
- A compatible UbiRSTP2ONVIF container image. This package verifies its original ONVIF route module before mounting the modified module (see below).

## Installation

Open a shell on your Docker host. On Synology, enable SSH in Control Panel and use the configured SSH port. Copy/extract this directory into a private shared folder, for example `/volume1/docker/snapmaker-u1-protect`. Use a Docker-authorized account; prefix Docker or installer commands with `sudo` as necessary.

### 1. Find the printer's token

Follow [SimplyPrint's stock-firmware webcam streaming guide, Method B](https://help.simplyprint.io/en/article/how-to-enable-webcam-streaming-on-the-snapmaker-u1-ia9os7/#2-method-b-stock-firmware--external-keepalive). Obtain the token from your own printer's authenticated WebSocket session. Do not publish it or paste the token into an issue. Firmware changes may alter the method.

### 2. Set local parameters

```sh
cp .env.example .env
chmod 600 .env
vi .env
```

| Setting | Meaning |
|---|---|
| PRINTER_IP | Actual U1 IP address |
| PRINTER_TOKEN | Printer WebSocket token (single-quoted literal) |
| CAMERA_IP | Free IP for the virtual camera on the camera VLAN |
| LAN_SUBNET | Camera VLAN subnet in CIDR notation |
| LAN_GATEWAY | Router IP on that VLAN |
| LAN_PARENT | Docker host interface on camera VLAN |
| LAN_NETWORK | Name for project macvlan network |
| CAMERA_PREFIX | Same prefix length as LAN_SUBNET |
| CAMERA_MAC | Normally blank; optional actual worker MAC fallback |
| ADMIN_BIND_IP | Host's management IP address |
| ADMIN_PORT | Management UI host port (default 18080) |
| ADMIN_USERNAME / ADMIN_PASSWORD | Your private management login |
| STREAM_ID | Leave blank for the first stage |
| BRIDGE_IMAGE | Compatible UbiRSTP2ONVIF image tag/digest |

Use literal unquoted IPs, subnet, interface name, image references and stream ID. Use single quotes for the token/password (so dollar signs remain literal). If a secret contains a single quote, escape it using Docker Compose dotenv syntax. Avoid committing the real `.env`.

Check your network interface with `ip -br addr` or `ip addr`; on Synology the correct interface might be an Open vSwitch interface such as `ovs_eth0`, a bond, or an existing VLAN subinterface. Do not change VLAN settings on a production NAS just to run this package.

### 3. Start the stream and control plane

```sh
sudo ./install.sh bootstrap
sudo docker compose logs --tail 30 snapmaker-cam-keepalive snapmaker-cam-encoder
```

The keepalive log should report wake signals; encoder should report starting its H.264 publisher. In logs, repeated retry messages are an error, not success.

From the management network open `http://ADMIN_BIND_IP:ADMIN_PORT` in your browser, substituting the settings you entered. Login with the admin credentials from `.env`.

Create a new active RTSP stream in the UbiRSTP2ONVIF UI:

| Field | Value |
|---|---|
| Name | Snapmaker U1 |
| RTSP URL | `rtsp://snapmaker-rtsp:8554/snapmaker` |
| Active | Yes |
| ONVIF name/model | Snapmaker U1 / U1 |
| RTSP username/password | Leave blank |

Keep the default shared mode for the control-plane stream record. This project's worker is deployed separately by Compose; do not deploy another worker from the UI. Save the stream. The exact UI labels can vary by upstream image.

Find its UUID, either in the stream detail/API response or by opening your browser's developer console **on the authenticated admin UI** and running:

```js
fetch('/api/streams').then(r => r.json()).then(console.log)
```

Copy the `id` of the Snapmaker U1 stream into `.env` as `STREAM_ID=...` (without quotes).

### 4. Start the virtual camera

```sh
sudo ./install.sh start
sudo ./install.sh status
```

This creates or validates the macvlan network, checks the upstream module fingerprint, and starts the patched worker, go2rtc and NGINX. If the fingerprint is different, the installer stops rather than running an unverified patch on a changed upstream build. The correct compatible image is the one containing the original routes.js with the hash in `patches/upstream.sha256`. The exact upstream image digest from the original installation was not captured for this package; see compatibility below.

From **another device** on the camera VLAN (not the Docker host), use VLC's Open Network Stream:

```text
rtsp://CAMERA_IP:8554/camera
```

Substitute the virtual camera's IP. If the picture works, test the real JPEG snapshot at `http://CAMERA_IP/onvif/snapshot`. Also test ONVIF using a SOAP POST, not a normal browser GET. Example from Linux/macOS (replace IP):

```sh
curl -i -H 'Content-Type: application/soap+xml; charset=utf-8' \
  --data '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body><GetDeviceInformation xmlns="http://www.onvif.org/ver10/device/wsdl"/></s:Body></s:Envelope>' \
  http://192.168.1.51/onvif/device_service
```

Expect HTTP 200 and SOAP XML containing the Snapmaker manufacturer and the stream UUID.

### 5. Adopt in UniFi Protect

1. Enable third-party/ONVIF camera discovery in Protect.
2. Wait for the virtual camera to appear, or use advanced/manual adoption by the virtual camera IP if available.
3. Use username `onvif` and any non-empty password if the Protect UI requires one. The worker deliberately omits ONVIF_PASSWORD; it does not validate these credentials. Do not use your printer or admin password.
4. Confirm the camera shows Online and a live image. Verify actual recorded playback separately and select the desired recording policy. Motion detection, audio, PTZ, and other advanced functionality are not implemented or validated.

## Network and security

The camera presents **unauthenticated ONVIF and RTSP on a trusted, isolated camera VLAN**. The original upstream worker only understands HTTP Basic authentication; the successful Protect setup used a worker with authentication disabled. The Protect login prompt does not mean the virtual camera is enforcing credentials. This is a compatibility bridge, not a security appliance.

- Do not forward these ports to the internet. Restrict them to your Protect console and trusted management/testing clients. Go2rtc's API is bound to loopback; the worker itself also listens on 8080.
- Protect needs access to the virtual camera on TCP 80 for SOAP/snapshot, TCP 8554 for RTSP, and UDP 3702 for discovery (same VLAN is easiest). Allow the backend access to the U1's TCP 80 and 7125.
- The control plane is bound only to the management IP specified in .env, but uses HTTP. Use it on trusted networks only. Docker administrators can see environment variables and inspect volumes.
- The Docker host cannot normally reach its own macvlan child directly. Test from another LAN device; routing between separate VLANs depends on your firewall.
- Do not use the same camera IP as your physical printer or another host.

## Compatibility and upgrades

The patch is derived from the exact JavaScript module used in the working installation. It adds date/time, NIC identification, a full H.264 ONVIF profile, corrected RTSP advertisement and a real JPEG snapshot response. It replaces the worker module via a read-only bind mount; it does not change the upstream image or modify printer firmware.

The installer checks the normalized SHA-256 of the upstream routes.js (CRLF converted to LF, trailing whitespace removed), and checks the running control image ID matches the worker image reference. Upstream `latest` can change. If it no longer matches, retrieve a compatible image from a known working installation or update the patch against the new upstream source and re-test. An existing successful installation can inspect the image digest with:

```sh
sudo docker inspect --format '{{.Image}}' ubirstp2onvif-snapmaker-u1
sudo docker image inspect ghcr.io/itsh-neumeier/ubirstp2onvif:latest --format '{{json .RepoDigests}}'
```

The first command is an image ID; the second lists registry digests for the referenced local tag. Check that the tag points to the same image ID before choosing a digest. Pin `BRIDGE_IMAGE` to the compatible registry digest if available. Do not blindly replace the fingerprint with a hash from an unknown image. Other upstream dependencies should also be pinned and tested for a reproducible release. Back up `.env`, the project files and the named database volume before future upgrades.

## Operations and troubleshooting

| Symptom | Check |
|---|---|
| No JPEG or encoder continuously retries | Printer token, printer IP, camera wake log, TCP 7125, stock firmware behavior |
| UI shows unhealthy stream | Encoder and MediaMTX logs; RTSP path must be snapmaker |
| VLC works but Protect cannot adopt | Test SOAP POST, worker and NGINX logs, image hash, correct IP and VLAN |
| Protect requests a password | Use a non-empty placeholder; this worker intentionally has no password configured |
| ONVIF request returns HTML | Verify the port 80 NGINX proxy and test POST with SOAP body, not GET |
| NIC unavailable SOAP fault | Inspect the worker macvlan interface; set CAMERA_MAC to its actual MAC if necessary |
| Protect shows offline after reboot | Verify all services, static address, database/stream ID and go2rtc sidecar |
| No discovery from different VLAN | Try manual IP adoption or put virtual camera on the Protect console's VLAN |
| Cannot reach camera from NAS | Expected macvlan host isolation; test from another computer |

```sh
sudo docker compose --profile camera logs --tail 100 camera-snapmaker-u1 onvif-proxy go2rtc
sudo docker compose logs --tail 100 snapmaker-cam-keepalive snapmaker-cam-encoder snapmaker-rtsp
sudo ./install.sh status
sudo ./install.sh stop
```

To resume, run `docker compose --profile camera up -d --no-build --pull never` only if all previously verified images and configuration are unchanged. Otherwise re-run the installer stages. The stop command preserves the database, downloaded images and network. Do not remove the named database volume unless you intend to lose stream records.

## Development

```sh
node --check patches/routes.js
node --test tests/onvif.test.mjs
python -m unittest discover -s tests
sh -n install.sh
```

These tests validate syntax, generated ONVIF SOAP responses using stubs and encoder settings; they do not simulate Protect adoption or run a real camera. For Compose validation copy .env.example to .env and run `docker compose --profile camera config --quiet`.

## Acknowledgments

- [UbiRSTP2ONVIF](https://github.com/itsh-neumeier/UbiRSTP2ONVIF) — upstream MIT-licensed ONVIF bridge.
- [SimplyPrint](https://help.simplyprint.io/en/article/how-to-enable-webcam-streaming-on-the-snapmaker-u1-ia9os7/) — stock U1 camera wake-up method.
- [MediaMTX](https://github.com/bluenviron/mediamtx), [go2rtc](https://github.com/AlexxIT/go2rtc), [FFmpeg](https://ffmpeg.org/) and [NGINX](https://nginx.org/).
- Initial integration tested on a Synology NAS and UDM Pro; no personal network credentials included.

MIT license for the project and modified upstream route module. See LICENSE and THIRD_PARTY_NOTICES.md.
