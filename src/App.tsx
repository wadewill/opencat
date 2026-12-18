import { Database, Moon, ShieldCheck, Sun } from "lucide-react";
import { useEffect, useState } from "react";

type Theme = "light" | "dark";

const THEME_KEY = "opencat.theme";

function initialTheme(): Theme {
  if (typeof window === "undefined") {
    return "light";
  }
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(THEME_KEY);
  } catch {
    stored = null;
  }
  if (stored === "light" || stored === "dark") {
    return stored;
  }
  if (typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Theme still applies for the current session when storage is unavailable.
    }
  }, [theme]);

  const nextTheme: Theme = theme === "light" ? "dark" : "light";

  return (
    <main className="flex min-h-screen flex-col bg-app text-ink">
      <header className="flex h-14 items-center justify-between border-b border-line bg-surface px-5">
        <div className="flex items-center gap-3">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-accent-fg">
            <Database aria-hidden="true" size={18} />
          </span>
          <span className="text-base font-semibold tracking-tight">OpenCat</span>
          <span className="rounded bg-raised px-2 py-0.5 font-mono text-xs text-muted">
            MySQL Studio
          </span>
        </div>
        <button
          type="button"
          onClick={() => setTheme(nextTheme)}
          aria-label={nextTheme === "dark" ? "切换到深色主题" : "切换到浅色主题"}
          className="inline-flex h-9 items-center gap-2 rounded-lg border border-line px-3 text-sm text-ink transition-colors hover:bg-raised"
        >
          {theme === "dark" ? (
            <Sun aria-hidden="true" size={16} />
          ) : (
            <Moon aria-hidden="true" size={16} />
          )}
          {theme === "dark" ? "浅色" : "深色"}
        </button>
      </header>

      <section className="flex flex-1 items-center justify-center p-8">
        <div className="w-full max-w-2xl rounded-2xl border border-line bg-surface p-8 shadow-sm">
          <div className="mb-4 inline-flex items-center gap-2 rounded-full bg-raised px-3 py-1 text-xs font-medium text-muted">
            <ShieldCheck aria-hidden="true" size={14} />
            Tauri v2 · Rust · React · TypeScript
          </div>
          <h1 className="mb-3 text-3xl font-semibold tracking-tight">OpenCat 已就绪</h1>
          <p className="mb-6 text-sm leading-7 text-muted">
            MySQL 桌面客户端的基础架构已经搭建完成。连接管理、对象浏览、SQL 编辑与结果表格将由后续模块接入。
          </p>
          <div className="grid gap-3 sm:grid-cols-3">
            {[
              ["安全编码", "BIGINT / DECIMAL 无损字符串传输"],
              ["SQL 工作台", "CodeMirror 6 多语句执行与取消"],
              ["结果浏览", "虚拟化表格与在线编辑预览"],
            ].map(([title, detail]) => (
              <div key={title} className="rounded-xl border border-line bg-raised p-4">
                <h2 className="mb-1 text-sm font-medium">{title}</h2>
                <p className="text-xs leading-5 text-muted">{detail}</p>
              </div>
            ))}
          </div>
        </div>
      </section>
    </main>
  );
}

export default App;
