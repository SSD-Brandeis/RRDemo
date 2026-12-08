# The demo with real runs, for machines without native binaries (Windows, Intel Macs, ...).
#   docker build -t rrdemo .
#   docker run --rm -p 8765:8765 rrdemo        # then open http://localhost:8765
# It uses the static Linux binaries in backend/bin/. To build them from source instead,
# use backend/build/Dockerfile.source.
FROM python:3.12-slim
ARG TARGETARCH
WORKDIR /demo
COPY index.html ./
COPY css ./css
COPY fonts ./fonts
COPY images ./images
COPY js ./js
COPY data ./data
COPY backend/*.py ./backend/
COPY backend/bin ./backend/bin
RUN set -e; arch="$(uname -m)"; case "$arch" in aarch64) arch=arm64 ;; amd64) arch=x86_64 ;; esac; \
    dir="backend/bin/linux-$arch"; \
    if [ ! -f "$dir/working_version" ]; then echo "No Linux binaries for $arch in backend/bin. Build them with backend/build/Dockerfile.source, or run this image with --platform linux/amd64." >&2; exit 1; fi; \
    chmod +x "$dir"/working_version "$dir"/tectonic-cli; \
    find backend/bin -mindepth 1 -maxdepth 1 ! -name "linux-$arch" -exec rm -rf {} +
ENV RRDEMO_WORK=/tmp/rrdemo
EXPOSE 8765
CMD ["python3", "backend/server.py", "--host", "0.0.0.0"]
