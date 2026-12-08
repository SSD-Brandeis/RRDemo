#!/bin/sh
# Starts the RangeReduce demo with real RocksDB runs at http://localhost:8765.
# Uses the binaries shipped in backend/bin/ for this machine; falls back to Docker.
#   ./start.sh                 # both engines at once (faster)
#   ./start.sh --sequential    # one after the other (cleaner timings)
set -e
cd "$(dirname "$0")"
PORT="${PORT:-8765}"
os="$(uname -s | tr '[:upper:]' '[:lower:]')"
arch="$(uname -m)"; case "$arch" in aarch64) arch=arm64 ;; amd64) arch=x86_64 ;; esac
bin="backend/bin/$os-$arch"
url="http://localhost:$PORT"

open_page() { ( sleep 1.5; if command -v open >/dev/null 2>&1; then open "$url"; elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$url" >/dev/null 2>&1; fi ) & }

if [ -f "$bin/working_version" ] && [ -f "$bin/tectonic-cli" ] && command -v python3 >/dev/null 2>&1; then
  chmod +x "$bin/working_version" "$bin/tectonic-cli" 2>/dev/null || true
  # A zip downloaded on macOS marks files as quarantined, which blocks unsigned programs.
  [ "$os" = darwin ] && xattr -dr com.apple.quarantine "$bin" 2>/dev/null || true
  if "$bin/tectonic-cli" --version >/dev/null 2>&1; then
    echo "Open $url  (Ctrl-C to stop)"
    open_page
    exec python3 backend/server.py --port "$PORT" "$@"
  fi
  echo "The binaries in $bin don't run here; trying Docker." >&2
fi

if command -v docker >/dev/null 2>&1; then
  plat=""
  if [ ! -f "backend/bin/linux-$arch/working_version" ]; then plat="--platform linux/amd64"; fi
  echo "No native binaries for $os-$arch; running the demo in Docker." >&2
  docker build $plat -t rrdemo .
  echo "Open $url  (Ctrl-C to stop)"
  open_page
  exec docker run --rm $plat -p "$PORT:8765" rrdemo
fi

cat >&2 <<MSG
Can't start the demo on $os-$arch:
  - native binaries need backend/bin/$os-$arch/ and python3, and
  - the fallback needs Docker (https://docs.docker.com/get-docker/).
As a last resort, build the binaries with backend/build/build.sh.
The simulator and recorded runs still work without any of this: open index.html.
MSG
exit 1
