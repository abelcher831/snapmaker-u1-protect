FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir websocket-client==1.8.0
ENV PYTHONUNBUFFERED=1
WORKDIR /opt/camera
COPY keepalive.py encoder.py ./
