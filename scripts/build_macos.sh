#!/usr/bin/env bash
# Builds the OpenCat macOS .app and .dmg release artifacts.
# Safe and non-destructive: runs frontend + Rust release build, leaves all
# existing files outside src-tauri/target/release/bundle untouched.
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

TARGET="${OPENCAT_MAC_TARGET:-}"
BUNDLES="${OPENCAT_MAC_BUNDLES:-app,dmg}"

echo "[OpenCat] Running test gates before packaging..."
pnpm typecheck
pnpm test -- --run
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings

echo "[OpenCat] Building release bundles: ${BUNDLES}${TARGET:+ (target ${TARGET})}"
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
find "${BUNDLE_DIR}" -maxdepth 3 \( -name "*.app" -o -name "*.dmg" \) -print 2>/dev/null || true
