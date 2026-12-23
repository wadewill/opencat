#!/usr/bin/env bash
# Verifies the locally built OpenCat .app and mounts the .dmg read-only to
# confirm its contents. Non-destructive: temporary mount is removed on exit.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

BUNDLE_DIR="src-tauri/target/release/bundle"
APP_PATH="${BUNDLE_DIR}/macos/OpenCat.app"
DMG_PATH="${BUNDLE_DIR}/dmg/OpenCat_0.2.0_aarch64.dmg"

for candidate in "${BUNDLE_DIR}"/dmg/OpenCat_*.dmg; do
  if [[ -f "${candidate}" ]]; then DMG_PATH="${candidate}"; break; fi
done

if [[ ! -d "${APP_PATH}" ]]; then
  echo "Missing app bundle: ${APP_PATH}" >&2
  exit 1
fi
if [[ ! -f "${DMG_PATH}" ]]; then
  echo "Missing dmg: ${DMG_PATH}" >&2
  exit 1
fi

BIN_PATH="${APP_PATH}/Contents/MacOS/opencat"
PLIST_PATH="${APP_PATH}/Contents/Info.plist"
RESOURCE_DIR="${APP_PATH}/Contents/Resources"

echo "== App bundle =="
ls -ld "${APP_PATH}"
file "${BIN_PATH}"
[[ -x "${BIN_PATH}" ]] || { echo "Executable bit missing"; exit 1; }
lipo -info "${BIN_PATH}"
codesign -dv --verbose=2 "${APP_PATH}" 2>&1 | head -12 || true

echo "== Info.plist =="
/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "${PLIST_PATH}"
/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "${PLIST_PATH}"
/usr/libexec/PlistBuddy -c "Print :CFBundleVersion" "${PLIST_PATH}"
/usr/libexec/PlistBuddy -c "Print :CFBundleIconFile" "${PLIST_PATH}"
/usr/libexec/PlistBuddy -c "Print :LSMinimumSystemVersion" "${PLIST_PATH}"
/usr/libexec/PlistBuddy -c "Print :LSApplicationCategoryType" "${PLIST_PATH}" || true

echo "== Embedded frontend resources =="
[[ -d "${RESOURCE_DIR}" ]] || { echo "No Resources directory"; exit 1; }
find "${RESOURCE_DIR}" -maxdepth 3 -type f -print | head -20
echo "Binary strings check (index assets present):"
strings "${BIN_PATH}" | grep -m 3 -E 'index-[A-Za-z0-9_-]+\.(js|css)' || true

echo "== DMG =="
ls -lh "${DMG_PATH}"
hdiutil imageinfo "${DMG_PATH}" | grep -E 'Format:|Partition|Class Name' | head -8 || true

MOUNT_POINT="$(mktemp -d /tmp/opencat-dmg-mount.XXXXXX)"
cleanup() {
  hdiutil detach "${MOUNT_POINT}" -quiet -force >/dev/null 2>&1 || true
  rmdir "${MOUNT_POINT}" >/dev/null 2>&1 || true
}
trap cleanup EXIT
hdiutil attach -readonly -nobrowse -mountpoint "${MOUNT_POINT}" "${DMG_PATH}" >/dev/null
echo "Mounted contents:"
ls -la "${MOUNT_POINT}"
[[ -d "${MOUNT_POINT}/OpenCat.app" ]] || { echo "DMG missing OpenCat.app"; exit 1; }
[[ -L "${MOUNT_POINT}/Applications" ]] || { echo "DMG missing Applications link"; exit 1; }
hdiutil detach "${MOUNT_POINT}" -quiet
rmdir "${MOUNT_POINT}" >/dev/null 2>&1 || true
trap - EXIT
echo "DMG verified and unmounted cleanly."
