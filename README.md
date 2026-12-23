# OpenCat

简体中文 | [English](README.en.md)

OpenCat 是一款基于 Tauri v2、Rust 与 React 构建的原生 MySQL 桌面客户端，提供类似 Navicat 的数据库工作台体验，并针对宽表和大结果集做了性能优化与稳定性加固。

## 功能特性

- **原生桌面应用** — 使用 Tauri v2 支持 macOS、Windows 和 Linux；后端为 Rust + `mysql_async`，前端为 React 19 + TypeScript。
- **对象浏览器** — 浏览连接、数据库、表、视图、存储过程/函数及表元数据；支持新建数据库/表、查看建表 DDL，以及管理表结构（字段、索引、外键、注释）。
- **SQL 查询工作台** — CodeMirror 6 SQL 编辑器，支持多语句执行、多结果标签页、警告/消息查看、查询历史、保存查询、跨 Tab 共享自动补全缓存，以及长查询取消。
- **高性能数据表格** — 采用行/列虚拟化，10,000+ 行宽表仍保持流畅；支持固定表头、单元格内联编辑、排序、筛选、分页，以及数值、JSON、二进制、NULL 和 Unicode 文本等类型的安全渲染。
- **安全流式导出** — 支持将查询结果或已加载结果集导出为 CSV（UTF-8 BOM）、JSON 或 SQL INSERT；后台专用写盘线程异步落盘，支持导出取消与超时保护、公式注入防护、JSON 重复列名稳定处理、覆盖确认以及流式字节/行数预算。
- **连接池与稳定性保护** — 单池空闲自动回收、按连接单飞重连、全局及同实例连接数预算控制、断连前自动终止活动查询、全链路超时与脏连接隔离，以及多语句总内存预算与前端非活跃标签页 LRU 内存回收。
- **只读连接策略** — 由 Rust 后端对写操作命令、写 SQL、可执行注释与锁定读取做严格拦截并叠加会话层只读保护（生产环境仍建议配合 MySQL 只读账号权限使用）。
- **本地加密存储** — 使用 AES-256-GCM 加密保存密码、查询历史 SQL 和已保存查询，全量异步原子落盘，密钥文件 `.opencat.key` 以严格权限保存在数据目录中；支持旧版明文数据的迁移。

## 技术栈

| 层级 | 技术 |
| --- | --- |
| 桌面壳 | Tauri v2（`@tauri-apps/api` 2.9.1，CLI 2.9.5） |
| 后端 | Rust 1.84.1+、`mysql_async`、Tokio、Serde、Ring（AES-GCM） |
| 前端 | React 19、TypeScript 5、Vite 6、Zustand、Tailwind CSS、CodeMirror 6、TanStack Table/Virtual、Lucide 图标 |
| 测试 | Vitest + Testing Library（前端）、Rust 单元测试及真实 MySQL 8 集成测试 |
| CI/CD | GitHub Actions 发布工作流，构建 macOS、Windows、Linux 安装包 |

## 架构概览

```text
React + TypeScript UI（src/）
        │  类型化 IPC（src/api/client.ts，camelCase 契约）
        ▼
Tauri 命令（src-tauri/src/commands.rs，共 28 个命令）
        │
        ├── MySQL 引擎与查询执行（mysql_async、连接池、取消）
        ├── 元数据与 DDL 辅助（INFORMATION_SCHEMA、安全标识符引用）
        ├── 流式导出 / 渲染（export.rs）
        └── 本地加密存储（storage.rs，AES-256-GCM）
```

Rust 端（`src-tauri/src/types.rs`）与 TypeScript 端（`src/types/ipc.ts`）保持 1:1 的 IPC 类型契约。在普通浏览器中（非 Tauri 运行时）前端会懒加载并启用内置 mock 传输层，便于无桌面壳开发调试；打包后的应用始终使用真实 Tauri 传输层。

## 环境要求

- Node.js 22+
- pnpm 11（`corepack enable pnpm`）
- Rust 1.84.1 stable，并安装 `rustfmt` 和 `clippy`
- 各平台构建依赖：
  - **macOS：** Xcode Command Line Tools（仅签名/公证时需要完整 Xcode）
  - **Windows：** Rust MSVC 工具链和 Visual Studio C++ Build Tools
  - **Linux：** `libwebkit2gtk-4.1-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev`、`patchelf`、`libgtk-3-dev`、`libsoup-3.0-dev`、`libjavascriptcoregtk-4.1-dev`、`libxdo-dev`、`libssl-dev`，构建 RPM 还需 `rpm`

## 快速开始

```sh
git clone https://github.com/wadewill/opencat.git
cd opencat
pnpm install --frozen-lockfile

# 仅运行浏览器端预览（使用内置 mock 传输层）
pnpm dev

# 启动完整原生桌面应用
pnpm tauri dev
```

构建生产前端资源和各平台安装包：

```sh
pnpm build             # 类型检查 + Vite 生产构建
pnpm tauri build       # 原生应用与当前平台安装包

pnpm build:mac         # macOS：.app + .dmg
pnpm build:windows     # Windows：NSIS .exe + WiX .msi
pnpm build:linux       # Linux：.deb + .rpm + .AppImage
```

每个 `build:*` 脚本都会先执行前端/Rust 质量检查再打包，并且只写入 `dist/` 和 `src-tauri/target/`。

## 测试

运行基础检查：

```sh
pnpm typecheck
pnpm vitest run
cargo test --manifest-path src-tauri/Cargo.toml --lib --quiet
```

运行完整 Rust 检查：

```sh
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

### 真实 MySQL 8 集成测试

仓库提供了隔离的 MySQL 8 测试实例脚本和真实后端集成测试（`src-tauri/tests/mysql_live_integration.rs`）。

```sh
# 需要本机安装 MySQL 8；测试数据位于 /tmp/opencat-mysql-test 独立目录
./scripts/setup_test_mysql.sh

cargo test --manifest-path src-tauri/Cargo.toml --test mysql_live_integration -- --nocapture

./scripts/stop_test_mysql.sh
```

该脚本不会触碰系统已有的 MySQL 服务或数据目录。

## 本地数据与安全

- 连接配置、查询历史和已保存查询保存在应用数据目录中，文件权限为 `0600`（目录为 `0700`）。
- 密码以及保存查询/历史 SQL 使用 AES-256-GCM 加密后异步原子落盘；密钥保存在同目录的 `.opencat.key` 中并限制访问权限。
- 密码不会出现在表格渲染、导出内容或日志中。
- 只读连接会在 Rust 后端执行前拒绝写操作命令、写 SQL、可执行注释及锁定读取，并叠加会话层只读保护。
- SQL 多语句结果集受全局字节与行数预算限制，大二进制字段默认截断预览；导出路径执行行/字节上限与超时控制，并防护电子表格公式注入。

## 发布与 CI

`.github/workflows/release.yml` 会在推送 `v*` 标签、创建针对 `main` 的 Pull Request，或手动执行 `workflow_dispatch` 时运行，并执行：

1. Linux 环境下的测试门禁（前端测试、Rust 格式/静态检查/单元测试，以及真实 MySQL 8 集成测试）。
2. 构建 macOS（`app`、`dmg`）、Windows（`nsis`、`msi`）和 Linux（`deb`、`rpm`、`appimage`）安装包。
3. 当推送的引用匹配 `v*`（或手动触发 `workflow_dispatch`）时创建 GitHub Release。

签名是可选的：未签名安装包可用于本地测试和 CI 冒烟验证。如需签名/公证，请在仓库 GitHub Actions Secrets 中配置工作流引用的 Apple/Windows 密钥（`APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID`、`WINDOWS_CERTIFICATE_BASE64`、`WINDOWS_CERTIFICATE_PASSWORD` 等）。

## 仓库说明

- `docs/` 与 `artifacts/` 已有意忽略，不会发布到 GitHub；其中包含开发验证记录、本地构建证据和截图。
- 构建产物（`dist/`、`src-tauri/target/`）、依赖目录、`.env*`、日志、本地数据库和机器特定的 Cargo 镜像配置都已忽略。
- 所有提交历史使用匿名贡献者身份，不包含个人凭据或内部环境信息。

## 许可证

OpenCat 采用 **MIT + NO CLAUDE License (MITNC-1.0)**（`LicenseRef-MITNC-1.0`）协议发布，完整条款见 [LICENSE](LICENSE)。
