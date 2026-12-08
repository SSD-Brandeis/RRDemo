#!/usr/bin/env bash
# Builds the two programs the demo runs and puts them in backend/bin/<platform>/:
#   working_version  RangeReduce's driver on its RocksDB 8.5 fork, with the demo's trace patch
#   tectonic-cli     the workload generator
#
# You only need this if backend/bin/ has nothing for your machine and Docker is not
# an option. CI (.github/workflows/binaries.yml) runs it for every platform.
#
#   backend/build/build.sh            # build for this machine
#   JOBS=8 backend/build/build.sh     # parallel jobs (default: all cores)
#
# Needs: git, cmake, a C++20 compiler, and Rust (cargo). Works with macOS's bash 3.2,
# where "${empty_array[@]}" fails under set -u, hence the ${a[@]+"${a[@]}"} form below.
set -euo pipefail

RR_REPO=${RR_REPO:-https://github.com/SSD-Brandeis/RangeReduce.git}
RR_REF=${RR_REF:-4e19184ce3197b02cba16852803e1359d0f77eae}
TECTONIC_REPO=${TECTONIC_REPO:-https://github.com/SSD-Brandeis/tectonic.git}
TECTONIC_REF=${TECTONIC_REF:-841010999c136dec99b3ffc6fbf0465dd5285392}

HERE="$(cd "$(dirname "$0")" && pwd)"
BACKEND="$(dirname "$HERE")"
SRC="${SRC:-$HERE/src}"
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"; case "$ARCH" in aarch64) ARCH=arm64 ;; amd64) ARCH=x86_64 ;; esac
OUT="${OUT:-$BACKEND/bin/$OS-$ARCH}"
JOBS="${JOBS:-$( (nproc || sysctl -n hw.ncpu) 2>/dev/null || echo 2)}"

fetch() {  # fetch <repo> <commit> <dir>: a shallow checkout of one commit, no submodules
  if [ ! -d "$3/.git" ]; then
    git init -q "$3"
    git -C "$3" remote add origin "$1"
  fi
  git -C "$3" fetch -q --depth 1 origin "$2"
  git -C "$3" checkout -q --force FETCH_HEAD
}

echo "==> sources"
mkdir -p "$SRC" "$OUT"
fetch "$RR_REPO" "$RR_REF" "$SRC/RangeReduce"
fetch "$TECTONIC_REPO" "$TECTONIC_REF" "$SRC/tectonic"

echo "==> RocksDB fork ($JOBS jobs)"
CMAKE_EXTRA=()
LINK_EXTRA=()
if [ "$OS" = darwin ]; then
  export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-12.0}"
  CMAKE_EXTRA+=(-DCMAKE_OSX_DEPLOYMENT_TARGET="$MACOSX_DEPLOYMENT_TARGET")
else
  LINK_EXTRA+=(-static)
fi
cmake -S "$SRC/RangeReduce/lib/rocksdb" -B "$SRC/build-rocksdb" -DCMAKE_BUILD_TYPE=Release \
  -DPORTABLE=1 -DFAIL_ON_WARNINGS=OFF -DWITH_GFLAGS=OFF -DWITH_LIBURING=OFF -DWITH_JNI=OFF \
  -DWITH_TESTS=OFF -DWITH_TOOLS=OFF -DWITH_BENCHMARK_TOOLS=OFF -DWITH_CORE_TOOLS=OFF -DWITH_TRACE_TOOLS=OFF \
  -DWITH_SNAPPY=OFF -DWITH_LZ4=OFF -DWITH_ZLIB=OFF -DWITH_ZSTD=OFF -DWITH_BZ2=OFF \
  -DROCKSDB_BUILD_SHARED=OFF ${CMAKE_EXTRA[@]+"${CMAKE_EXTRA[@]}"} >/dev/null
cmake --build "$SRC/build-rocksdb" --target rocksdb -j "$JOBS"

echo "==> driver with the trace patch"
RR="$SRC/RangeReduce"
cp "$BACKEND/driver/trace_sampler.h" "$RR/include/"
git -C "$RR" checkout -q -- src/run_workload.cc
git -C "$RR" apply "$BACKEND/driver/run_workload.patch"
"${CXX:-c++}" -std=c++20 -O2 -fno-rtti -I"$RR/include" -I"$RR/lib/rocksdb/include" \
  "$RR"/src/{aux_time,buffer,db_env,event_listners,utils,run_workload,working_version}.cc \
  "$SRC/build-rocksdb/librocksdb.a" -lpthread -ldl ${LINK_EXTRA[@]+"${LINK_EXTRA[@]}"} -o "$OUT/working_version"
strip "$OUT/working_version" 2>/dev/null || true

echo "==> tectonic"
RUST_FLAGS="${RUSTFLAGS:-}"
TARGET_ARGS=()
TRIPLE=""
if [ "$OS" = linux ]; then
  TRIPLE="$(rustc -vV | sed -n 's/^host: //p')"
  RUST_FLAGS="$RUST_FLAGS -C target-feature=+crt-static"
  TARGET_ARGS=(--target "$TRIPLE")
fi
# tectonic uses a few nightly features; RUSTC_BOOTSTRAP lets a stable toolchain build it.
( cd "$SRC/tectonic" && RUSTC_BOOTSTRAP=1 RUSTFLAGS="$RUST_FLAGS" cargo build --release -p tectonic-cli ${TARGET_ARGS[@]+"${TARGET_ARGS[@]}"} )
BIN="$SRC/tectonic/target/release/tectonic-cli"
[ -n "$TRIPLE" ] && BIN="$SRC/tectonic/target/$TRIPLE/release/tectonic-cli"
cp "$BIN" "$OUT/tectonic-cli"
strip "$OUT/tectonic-cli" 2>/dev/null || true
chmod +x "$OUT/working_version" "$OUT/tectonic-cli"

cat > "$OUT/VERSION" <<EOF
working_version  SSD-Brandeis/RangeReduce@$RR_REF + backend/driver/run_workload.patch (RocksDB 8.5 fork, PORTABLE=1$([ "$OS" = linux ] && echo ', static' || true))
tectonic-cli     SSD-Brandeis/tectonic@$TECTONIC_REF
built            $(date -u +%Y-%m-%d) on $(uname -sm)
EOF
echo "==> done: $OUT"
ls -l "$OUT"
