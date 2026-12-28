#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CRATE_DIR="${SCRIPT_DIR}/../rust/audio-core"
OUT_DIR="${SCRIPT_DIR}/../android/src/main/jniLibs"
API_LEVEL="${ANDROID_API_LEVEL:-26}"

mkdir -p "${OUT_DIR}"

echo "[audiophile-core] Building arm64-v8a libaudio_core.so (API ${API_LEVEL}, 16 KB aligned)..."
cd "${CRATE_DIR}"
RUSTFLAGS="-C link-arg=-Wl,-z,max-page-size=16384 -C link-arg=-Wl,-z,common-page-size=16384" \
  cargo ndk -t arm64-v8a --platform "${API_LEVEL}" -o "${OUT_DIR}" build --release

SO_PATH="${OUT_DIR}/arm64-v8a/libaudio_core.so"
if [[ ! -f "${SO_PATH}" ]]; then
  echo "ERROR: Expected ${SO_PATH} was not generated." >&2
  exit 1
fi

echo "[audiophile-core] Checking ELF LOAD alignment for ${SO_PATH}..."
if command -v readelf >/dev/null 2>&1; then
  readelf -l "${SO_PATH}" | grep -E 'LOAD|Align' || true
  if ! readelf -l "${SO_PATH}" | awk '/LOAD/{getline; if ($0 ~ /0x4000|0x10000/) ok=1} END{exit !ok}'; then
    # readelf formats LOAD and Align on same or next line depending on version
    if ! readelf -lW "${SO_PATH}" | awk '$1=="LOAD" { if ($NF != "0x4000" && $NF != "0x10000") bad=1; found=1 } END { exit (!found || bad) }'; then
      echo "ERROR: libaudio_core.so is NOT 16 KB page-size aligned!" >&2
      exit 1
    fi
  fi
  echo "[audiophile-core] Verified >= 16 KB ELF LOAD alignment."
else
  echo "WARN: readelf not found; skipping alignment verification."
fi

ls -lh "${SO_PATH}"
