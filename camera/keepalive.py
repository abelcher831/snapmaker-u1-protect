"""Periodically keep the stock U1 camera awake via its LAN WebSocket."""
import json
import os
import time
from urllib.parse import quote
from websocket import create_connection

def wake_message():
    return {
        "id": int(time.time() * 1000),
        "jsonrpc": "2.0",
        "method": "camera.start_monitor",
        "params": {"domain": "lan", "interval": 0},
    }

def main():
    ip = os.environ["PRINTER_IP"]
    token = quote(os.environ["PRINTER_TOKEN"], safe="")
    url = f"ws://{ip}/websocket?token={token}"
    while True:
        try:
            ws = create_connection(url, timeout=5)
            try:
                ws.send(json.dumps(wake_message()))
                print("Camera wake signal sent", flush=True)
            finally:
                ws.close()
        except Exception as exc:
            # Don't log the URL: it contains a secret.
            print(f"Camera wake failed: {type(exc).__name__}", flush=True)
        time.sleep(10)

if __name__ == "__main__":
    main()
