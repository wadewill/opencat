# Builds the OpenCat Windows NSIS (.exe) and WiX (.msi) installers.
# Run on a Windows host with Rust (MSVC toolchain), Node.js 22+, pnpm, and
# the WebView2 runtime available. This script is invoked by the release CI.
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
    throw "pnpm is required. Install with: corepack enable pnpm"
}
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    throw "Rust/cargo is required. Install from https://rustup.rs"
}

Write-Host "[OpenCat] Running frontend and Rust test gates..."
pnpm typecheck
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm test -- --run
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
cargo fmt --manifest-path src-tauri/Cargo.toml --check
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$Bundles = if ($env:OPENCAT_WIN_BUNDLES) { $env:OPENCAT_WIN_BUNDLES } else { "nsis,msi" }
$Target = if ($env:OPENCAT_WIN_TARGET) { $env:OPENCAT_WIN_TARGET } else { "" }

Write-Host "[OpenCat] Building release bundles: $Bundles"
if ($Target) {
    pnpm tauri build --target $Target --bundles $Bundles
} else {
    pnpm tauri build --bundles $Bundles
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$BundleDir = "src-tauri\target\release\bundle"
if ($Target) { $BundleDir = "src-tauri\target\$Target\release\bundle" }

Write-Host "[OpenCat] Build complete. Artifacts:"
Get-ChildItem -Path $BundleDir -Recurse -Include *.exe,*.msi -ErrorAction SilentlyContinue |
    Select-Object FullName, Length
