"""Turn the printer's refreshed JPEG snapshots into a TCP RTSP H.264 stream."""
import os
import signal
import subprocess
import time
import urllib.request

FPS = 5
MAX_JPEG = 8 * 1024 * 1024

def ffmpeg_args(output):
    return [
        "ffmpeg", "-hide_banner", "-loglevel", "warning",
        "-f", "image2pipe", "-framerate", str(FPS), "-vcodec", "mjpeg",
        "-i", "pipe:0", "-an", "-vf", "scale=1280:720",
        "-c:v", "libx264", "-threads", "2", "-preset", "ultrafast",
        "-tune", "zerolatency", "-profile:v", "baseline",
        "-pix_fmt", "yuv420p", "-g", "10", "-b:v", "1000k",
        "-f", "rtsp", "-rtsp_transport", "tcp", output,
    ]

def read_jpeg(url):
    req = urllib.request.Request(url, headers={"Cache-Control": "no-cache"})
    with urllib.request.urlopen(req, timeout=5) as response:
        data = response.read(MAX_JPEG + 1)
    if len(data) > MAX_JPEG or not data.startswith(b"\xff\xd8"):
        raise ValueError("Invalid or oversized JPEG")
    return data

def stop_encoder(proc):
    if proc.poll() is None:
        proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
    if proc.stdin:
        proc.stdin.close()

def shutdown(_signum, _frame):
    raise SystemExit(0)

def main():
    signal.signal(signal.SIGTERM, shutdown)
    source, dest = os.environ["SNAPSHOT_URL"], os.environ["RTSP_URL"]
    while True:
        proc = None
        try:
            frame = read_jpeg(source)
            proc = subprocess.Popen(ffmpeg_args(dest), stdin=subprocess.PIPE, bufsize=0)
            print("Starting H.264 publisher", flush=True)
            while proc.poll() is None:
                tick = time.monotonic()
                # Raw pipe writes may be partial; keep writing until the entire JPEG is sent.
                pending = memoryview(frame)
                while pending:
                    count = proc.stdin.write(pending)
                    if not count:
                        raise BrokenPipeError("Encoder pipe closed")
                    pending = pending[count:]
                time.sleep(max(0.0, 1 / FPS - (time.monotonic() - tick)))
                frame = read_jpeg(source)
            raise RuntimeError("FFmpeg exited")
        except Exception as exc:
            print(f"Encoder retry: {type(exc).__name__}", flush=True)
        finally:
            if proc is not None:
                stop_encoder(proc)
        time.sleep(2)

if __name__ == "__main__":
    main()
