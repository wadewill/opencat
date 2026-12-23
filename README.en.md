# OpenCat

[简体中文](README.md) | English

OpenCat is a fast, native MySQL desktop client built with Tauri v2, Rust, and React. It pairs a navigable database workbench with a UI designed to stay responsive on wide tables and large result sets, backed by hardened connection, timeout, and memory safeguards.

## Highlights

- **Native desktop shell** — Tauri v2 for macOS, Windows, and Linux, with a Rust + `mysql_async` backend and a React 19 + TypeScript frontend.
- **Database explorer** — browse connections, databases, tables, views, routines, and table metadata; create databases/tables, inspect DDL, and manage table structure (columns, indexes, foreign keys, comments).
- **SQL workbench** — CodeMirror 6 SQL editor, multi-statement execution, multiple result tabs, warnings/messages, query history, saved queries, shared cross-tab autocomplete caching, and cancellation for long-running queries.
- **Virtualized data grid** — 10,000+ row tables stay responsive with row/column virtualization, sticky headers, inline editing, sorting, filtering, pagination, and type-aware rendering for numeric, JSON, binary, NULL, and Unicode text values.
- **Safe streaming export** — export query results or already-fetched result sets to CSV (UTF-8 BOM), JSON, or SQL INSERT using a dedicated blocking writer thread, cancellable export execution with timeouts, formula-injection guards, deterministic duplicate-column JSON keys, overwrite confirmation, and streaming byte/row budgets.
- **Connection & stability hardening** — idle pool reclamation, single-flight reconnect with generation checks, global and per-host connection budgets, active query cancellation on disconnect/edit/delete, end-to-end timeouts with dirty-connection disposal, cumulative multi-statement memory budgets, and frontend tab LRU memory eviction.
- **Read-only profiles** — enforced in the Rust backend for write-capable commands, write-bearing SQL, executable comments, and locking reads, paired with session-level read-only guards (use read-only MySQL accounts as the ultimate boundary in production).
- **Encrypted local storage** — passwords and saved query/history SQL are sealed with AES-256-GCM and persisted asynchronously via atomic writes using a per-installation `.opencat.key` stored with restrictive permissions; optional migration from legacy plaintext files is supported.

## Tech Stack

| Layer | Stack |
| --- | --- |
| Desktop shell | Tauri v2 (`@tauri-apps/api` 2.9.1, CLI 2.9.5) |
| Backend | Rust 1.84.1+, `mysql_async`, Tokio, Serde, Ring (AES-GCM) |
| Frontend | React 19, TypeScript 5, Vite 6, Zustand, Tailwind CSS, CodeMirror 6, TanStack Table/Virtual, Lucide icons |
| Tests | Vitest + Testing Library (frontend), Rust unit tests and live MySQL 8 integration suite |
| CI/CD | GitHub Actions release workflow for macOS, Windows, and Linux bundles |

## Architecture

```text
React + TypeScript UI (src/)
        │  typed IPC (`src/api/client.ts`, camelCase contract)
        ▼
Tauri commands (src-tauri/src/commands.rs, 28 commands)
        │
        ├── MySQL engine and query execution (`mysql_async`, pooling, cancellation)
        ├── Schema and DDL helpers (`INFORMATION_SCHEMA`, safe quoting)
        ├── Streaming export / rendering (`export.rs`)
        └── Encrypted local storage (`storage.rs`, AES-256-GCM)
```

The IPC contract is mirrored 1:1 between Rust (`src-tauri/src/types.rs`) and TypeScript (`src/types/ipc.ts`). In a plain browser (outside the Tauri runtime), the frontend lazily loads a mock transport so the UI can be developed and tested without a native shell; packaged builds use the real Tauri transport.

## Prerequisites

- Node.js 22+
- pnpm 11 (`corepack enable pnpm`)
- Rust 1.84.1 stable with `rustfmt` and `clippy`
- Platform build dependencies:
  - **macOS:** Xcode Command Line Tools (full Xcode is only needed for signing/notarization)
  - **Windows:** Rust MSVC toolchain and Visual Studio C++ Build Tools
  - **Linux:** `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `patchelf`, `libgtk-3-dev`, `libsoup-3.0-dev`, `libjavascriptcoregtk-4.1-dev`, `libxdo-dev`, `libssl-dev`, and `rpm` for RPM bundles

## Quick Start

```sh
git clone https://github.com/wadewill/opencat.git
cd opencat
pnpm install --frozen-lockfile

# Frontend-only browser preview (uses the built-in mock transport)
pnpm dev

# Full native desktop app
pnpm tauri dev
```

Build production frontend assets and native packages:

```sh
pnpm build             # typecheck + Vite production build
pnpm tauri build       # native app and platform bundles

pnpm build:mac         # macOS: .app + .dmg
pnpm build:windows     # Windows: NSIS .exe + WiX .msi
pnpm build:linux       # Linux: .deb + .rpm + .AppImage
```

Each `build:*` script runs the frontend/Rust quality gates before packaging and writes only into `dist/` and `src-tauri/target/`.

## Testing

Run the basic gates:

```sh
pnpm typecheck
pnpm vitest run
cargo test --manifest-path src-tauri/Cargo.toml --lib --quiet
```

Run the full Rust gates:

```sh
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

### Live MySQL 8 integration tests

The repository includes an isolated MySQL 8 test instance and a live backend integration suite (`src-tauri/tests/mysql_live_integration.rs`).

```sh
# Requires MySQL 8 binaries; uses an isolated data directory under /tmp/opencat-mysql-test
./scripts/setup_test_mysql.sh

cargo test --manifest-path src-tauri/Cargo.toml --test mysql_live_integration -- --nocapture

./scripts/stop_test_mysql.sh
```

The setup script never touches a system MySQL service or its data directory.

## Local Data and Security

- Connection profiles, query history, and saved queries are stored in the app data directory with `0600` file permissions (directory `0700`).
- Passwords and saved/history SQL are encrypted at rest with AES-256-GCM and persisted via asynchronous atomic writes; the key lives beside the data as `.opencat.key` with restricted permissions.
- Passwords are never rendered in the grid, exported content, or logs.
- Read-only profiles reject write-capable commands, write-bearing SQL, executable comments, and locking reads in the Rust backend before execution, alongside session-level read-only protection.
- Multi-statement SQL result sets are bounded by cumulative row and decoded-byte budgets, with bounded binary previews; export paths enforce row/byte/timeout limits and guard against spreadsheet formula injection.

## Release and CI

The GitHub Actions workflow in `.github/workflows/release.yml` runs:

1. Test gates on Linux with a live MySQL 8 service (frontend tests, Rust format/lint/tests).
2. Platform bundle builds for macOS (`app`, `dmg`), Windows (`nsis`, `msi`), and Linux (`deb`, `rpm`, `appimage`).
3. A GitHub Release when a tag matching `v*` is pushed (or manually dispatched).

Code signing is optional: unsigned builds work for local use and CI smoke tests. To sign/notarize, configure the Apple/Windows secrets referenced by the workflow (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`, `WINDOWS_CERTIFICATE_BASE64`, `WINDOWS_CERTIFICATE_PASSWORD`, etc.) in the repository's GitHub Actions secrets.

## Repository Notes

- `docs/` and `artifacts/` are intentionally ignored and not published to GitHub; they contain development verification notes, local build evidence, and screenshots.
- Build outputs (`dist/`, `src-tauri/target/`), dependencies, `.env*`, logs, local databases, and machine-specific Cargo mirror configuration are ignored.
- All committed history uses the project contributor identity; no personal credentials or internal environments are included.

## License

OpenCat is licensed under the **MIT + NO CLAUDE License (MITNC-1.0)** (`LicenseRef-MITNC-1.0`). See [LICENSE](LICENSE) for full terms and conditions.
