#!/usr/bin/env bash
# Builds OpenCat Linux packages on a Linux host (or the release CI Linux job).
# Artifacts: .deb (Debian/Ubuntu), .rpm (Fedora/RHEL) and .AppImage (portable).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

if ! command -v pnpm >/dev/null 2>&1; then
  echo "pnpm is required. Install with: corepack enable pnpm" >&2
  exit 1
fi
if ! command -v cargo >/dev/null 2>&1; then
  echo "Rust/cargo is required. Install from https://rustup.rs" >&2
  exit 1
fi

echo "[OpenCat] Running test gates before packaging..."
pnpm typecheck
pnpm test -- --run
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings

TARGET="${OPENCAT_LINUX_TARGET:-}"
BUNDLES="${OPENCAT_LINUX_BUNDLES:-deb,rpm,appimage}"

echo "[OpenCat] Building Linux release bundles: ${BUNDLES}${TARGET:+ (target ${TARGET})}"
if [[ -n "${TARGET}" ]]; then
  pnpm tauri build --target "${TARGET}" --bundles "${BUNDLES}"
else
  pnpm tauri build --bundles "${BUNDLES}"
fi

BUNDLE_DIR="src-tauri/target/release/bundle"
if [[ -n "${TARGET}" ]]; then
  BUNDLE_DIR="src-tauri/target/${TARGET}/release/bundle"
fi

echo "[OpenCat] Build complete. Artifacts:"
find "${BUNDLE_DIR}" -maxdepth 3 \( -name "*.deb" -o -name "*.rpm" -o -name "*.AppImage" \) -print 2>/dev/null || true
