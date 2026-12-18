import { CheckCircle2, Eye, EyeOff, Loader2, PlugZap, ShieldAlert, XCircle } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ipc } from "../../api/client";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { useAppStore, reportIpcError } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import type {
  ConnectionConfig,
  ConnectionSummary,
  ConnectionTestResult,
  SaveConnectionRequest,
  SslMode,
} from "../../types/ipc";
import { cn } from "../../lib/utils";

export type ConnectionModalMode = "create" | "edit" | "duplicate";

interface ConnectionModalProps {
  open: boolean;
  mode?: ConnectionModalMode;
  connection?: ConnectionSummary | null;
  onClose: () => void;
  onSaved?: (summary: ConnectionSummary) => void;
}

interface FormState {
  name: string;
  group: string;
  host: string;
  port: string;
  username: string;
  password: string;
  database: string;
  charset: string;
  connectTimeoutSecs: string;
  sslMode: SslMode;
  readOnly: boolean;
  color: string;
}

const COLORS = ["#0e7490", "#2563eb", "#7c3aed", "#db2777", "#dc2626", "#d97706", "#16a34a", "#475569"];
const META_KEY = "opencat.connectionMeta";

interface ConnectionMeta {
  group?: string;
  charset?: string;
}

function loadMeta(): Record<string, ConnectionMeta> {
  try {
    const raw = window.localStorage.getItem(META_KEY);
    return raw ? (JSON.parse(raw) as Record<string, ConnectionMeta>) : {};
  } catch {
    return {};
  }
}

function saveMeta(id: string, meta: ConnectionMeta): void {
  try {
    const all = loadMeta();
    all[id] = meta;
    window.localStorage.setItem(META_KEY, JSON.stringify(all));
  } catch {
    // Metadata is a display convenience and may be unavailable.
  }
}

const defaultForm: FormState = {
  name: "",
  group: "默认分组",
  host: "127.0.0.1",
  port: "3306",
  username: "root",
  password: "",
  database: "",
  charset: "utf8mb4",
  connectTimeoutSecs: "10",
  sslMode: "preferred",
  readOnly: false,
  color: COLORS[0] ?? "#0e7490",
};

const sslOptions: Array<{ value: SslMode; label: string }> = [
  { value: "disabled", label: "Disabled" },
  { value: "preferred", label: "Preferred" },
  { value: "required", label: "Required" },
  { value: "verifyCa", label: "Verify CA" },
  { value: "verifyIdentity", label: "Verify Identity" },
];

interface FieldProps {
  label: string;
  htmlFor: string;
  error?: string;
  hint?: string;
  required?: boolean;
  children: React.ReactNode;
}

function Field({ label, htmlFor, error, hint, required, children }: FieldProps) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <label htmlFor={htmlFor} className="text-[11px] font-medium text-muted">
          {label}
          {required ? <span aria-hidden="true"> *</span> : null}
        </label>
        {hint ? <span className="text-[10px] text-muted/80">{hint}</span> : null}
      </div>
      {children}
      {error ? <p className="text-[11px] text-danger">{error}</p> : null}
    </div>
  );
}

const inputClass =
  "h-9 w-full rounded-md border border-line bg-app px-3 text-xs text-ink outline-none transition-colors placeholder:text-muted/55 focus:border-accent focus:ring-2 focus:ring-accent/20 disabled:opacity-50";

export function ConnectionModal({
  open,
  mode = "create",
  connection = null,
  onClose,
  onSaved,
}: ConnectionModalProps) {
  const [form, setForm] = useState<FormState>(defaultForm);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const configRequestSerial = useRef(0);

  const title = useMemo(() => {
    if (mode === "edit") return "编辑连接";
    if (mode === "duplicate") return "复制连接";
    return "新建连接";
  }, [mode]);

  useEffect(() => {
    const serial = ++configRequestSerial.current;
    setLoadingConfig(false);
    if (!open) {
      setTestResult(null);
      setTestError(null);
      setErrors({});
      return;
    }
    if (!connection || mode === "create") {
      setForm({ ...defaultForm, color: COLORS[Math.floor(Math.random() * COLORS.length)] ?? COLORS[0] ?? "#0e7490" });
      return;
    }
    if (mode === "duplicate") {
      const meta = loadMeta()[connection.id];
      setForm({
        name: `${connection.name} 副本`,
        group: meta?.group ?? "默认分组",
        host: connection.host,
        port: String(connection.port),
        username: connection.username,
        password: "",
        database: connection.database ?? "",
        charset: meta?.charset ?? "utf8mb4",
        connectTimeoutSecs: "10",
        sslMode: connection.sslMode,
        readOnly: connection.readOnly,
        color: connection.color ?? COLORS[0] ?? "#0e7490",
      });
      return;
    }
    setLoadingConfig(true);
    ipc
      .getConnection({ connectionId: connection.id })
      .then((config) => {
        if (serial !== configRequestSerial.current) return;
        const meta = loadMeta()[connection.id];
        setForm({
          name: config.name,
          group: meta?.group ?? "默认分组",
          host: config.host,
          port: String(config.port),
          username: config.username,
          password: config.password,
          database: config.database ?? "",
          charset: meta?.charset ?? "utf8mb4",
          connectTimeoutSecs: String(config.connectTimeoutSecs),
          sslMode: config.sslMode,
          readOnly: config.readOnly,
          color: config.color ?? COLORS[0] ?? "#0e7490",
        });
      })
      .catch((error: unknown) => {
        if (serial !== configRequestSerial.current) return;
        reportIpcError(error, "读取连接配置失败");
      })
      .finally(() => {
        if (serial === configRequestSerial.current) setLoadingConfig(false);
      });
  }, [connection, mode, open]);

  const update = <K extends keyof FormState>(key: K, value: FormState[K]): void => {
    setForm((previous) => ({ ...previous, [key]: value }));
    setTestResult(null);
    setTestError(null);
    if (errors[key]) {
      setErrors((previous) => {
        const next = { ...previous };
        delete next[key];
        return next;
      });
    }
  };

  const validate = (): boolean => {
    const next: Record<string, string> = {};
    if (!form.name.trim()) next.name = "请输入连接名称";
    if (!form.host.trim()) next.host = "请输入主机地址";
    if (!form.username.trim()) next.username = "请输入用户名";
    const port = Number(form.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) next.port = "端口必须是 1–65535 之间的整数";
    const timeout = Number(form.connectTimeoutSecs);
    if (!Number.isFinite(timeout) || timeout < 1 || timeout > 120) next.connectTimeoutSecs = "超时时间应为 1–120 秒";
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const buildConfig = (id: string): ConnectionConfig => ({
    id,
    name: form.name.trim(),
    host: form.host.trim(),
    port: Number(form.port),
    username: form.username.trim(),
    password: form.password,
    database: form.database.trim() || null,
    sslMode: form.sslMode,
    connectTimeoutSecs: Number(form.connectTimeoutSecs) || 10,
    readOnly: form.readOnly,
    color: form.color,
  });

  const handleTest = async (): Promise<void> => {
    if (!validate()) return;
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const result = await ipc.testConnection({ config: buildConfig(connection?.id ?? "test-connection") });
      setTestResult(result);
    } catch (error: unknown) {
      reportIpcError(error, "测试连接失败");
      setTestError(error instanceof Error ? error.message : "测试连接失败");
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (): Promise<void> => {
    if (!validate()) return;
    setSaving(true);
    try {
      const request: SaveConnectionRequest = {
        id: mode === "edit" ? connection?.id ?? null : mode === "duplicate" ? null : connection?.id ?? null,
        name: form.name.trim(),
        host: form.host.trim(),
        port: Number(form.port),
        username: form.username.trim(),
        password: form.password,
        database: form.database.trim() || null,
        sslMode: form.sslMode,
        connectTimeoutSecs: Number(form.connectTimeoutSecs) || 10,
        readOnly: form.readOnly,
        color: form.color,
      };
      const summary = await ipc.saveConnection(request);
      saveMeta(summary.id, { group: form.group.trim() || "默认分组", charset: form.charset.trim() || "utf8mb4" });
      const connections = await ipc.listConnections();
      useConnectionStore.getState().setConnections(connections);
      useConnectionStore.getState().selectConnection(summary.id);
      useAppStore.getState().pushToast({ kind: "success", title: mode === "edit" ? "连接已更新" : "连接已保存", message: summary.name });
      useAppStore.getState().addActivity({ kind: "connection", title: `保存连接 ${summary.name}`, success: true });
      onSaved?.(summary);
      onClose();
    } catch (error: unknown) {
      reportIpcError(error, "保存连接失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title={title}
      subtitle="MySQL 连接配置 · 密码仅保存在本机安全存储"
      onClose={onClose}
      widthClass="max-w-2xl"
      testId="connection-modal"
      footer={
        <>
          <Button variant="ghost" icon={<PlugZap size={14} />} onClick={() => void handleTest()} disabled={testing || saving}>
            {testing ? <Loader2 size={14} className="animate-spin" /> : null}
            {testing ? "测试中…" : "测试连接"}
          </Button>
          <div className="flex-1" />
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void handleSave()} disabled={saving || loadingConfig}>
            {saving ? "保存中…" : mode === "edit" ? "保存修改" : "保存连接"}
          </Button>
        </>
      }
    >
      {loadingConfig ? (
        <div className="flex h-56 items-center justify-center gap-2 text-xs text-muted">
          <Loader2 size={16} className="animate-spin" />
          正在读取连接配置…
        </div>
      ) : (
        <div className="space-y-4">
          {testResult ? (
            <div
              role={testResult.success ? "status" : "alert"}
              className={cn(
                "flex items-start gap-2.5 rounded-lg border p-3 text-xs",
                testResult.success ? "border-success/30 bg-success/10 text-success" : "border-danger/30 bg-danger/10 text-danger",
              )}
            >
              {testResult.success ? <CheckCircle2 size={16} className="mt-0.5 shrink-0" /> : <XCircle size={16} className="mt-0.5 shrink-0" />}
              <div className="min-w-0 flex-1">
                {testResult.success ? (
                  <p className="font-medium">
                    MySQL {testResult.serverVersion ?? "8.x"} · {testResult.latencyMs ?? 0}ms
                  </p>
                ) : (
                  <>
                    <p className="font-medium">{testResult.error?.code ?? "CONNECTION_FAILED"} · {testResult.message}</p>
                    <p className="mt-1 break-words text-danger/90">{testResult.error?.message}</p>
                    {testResult.error?.mysqlErrno !== undefined || testResult.error?.sqlState ? (
                      <p className="mt-1 font-mono text-[10px] opacity-80">
                        {testResult.error.mysqlErrno !== undefined ? `mysqlErrno ${testResult.error.mysqlErrno}` : ""}
                        {testResult.error.sqlState ? ` · SQLSTATE ${testResult.error.sqlState}` : ""}
                      </p>
                    ) : null}
                  </>
                )}
              </div>
            </div>
          ) : null}
          {testError ? (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 p-3 text-xs text-danger">
              <ShieldAlert size={16} className="mt-0.5 shrink-0" />
              <span>{testError}</span>
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="连接名称" htmlFor="conn-name" error={errors.name} required>
              <input id="conn-name" className={inputClass} value={form.name} onChange={(event) => update("name", event.target.value)} placeholder="例如：本地开发 MySQL" />
            </Field>
            <Field label="分组" htmlFor="conn-group">
              <input id="conn-group" className={inputClass} value={form.group} onChange={(event) => update("group", event.target.value)} placeholder="默认分组" />
            </Field>
            <Field label="主机地址" htmlFor="conn-host" error={errors.host} required>
              <input id="conn-host" className={cn(inputClass, "font-mono")} value={form.host} onChange={(event) => update("host", event.target.value)} placeholder="127.0.0.1" />
            </Field>
            <div className="grid grid-cols-[1fr_auto] gap-4">
              <Field label="端口" htmlFor="conn-port" error={errors.port} required>
                <input id="conn-port" inputMode="numeric" className={cn(inputClass, "font-mono")} value={form.port} onChange={(event) => update("port", event.target.value)} placeholder="3306" />
              </Field>
              <Field label="字符集" htmlFor="conn-charset">
                <select id="conn-charset" className={inputClass} value={form.charset} onChange={(event) => update("charset", event.target.value)}>
                  <option value="utf8mb4">utf8mb4</option>
                  <option value="utf8mb3">utf8mb3</option>
                  <option value="latin1">latin1</option>
                  <option value="gbk">gbk</option>
                </select>
              </Field>
            </div>
            <Field label="用户名" htmlFor="conn-username" error={errors.username} required>
              <input id="conn-username" className={inputClass} value={form.username} onChange={(event) => update("username", event.target.value)} placeholder="root" autoComplete="username" />
            </Field>
            <Field label="密码" htmlFor="conn-password">
              <div className="relative">
                <input
                  id="conn-password"
                  type={showPassword ? "text" : "password"}
                  className={cn(inputClass, "pr-9")}
                  value={form.password}
                  onChange={(event) => update("password", event.target.value)}
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                  onClick={() => setShowPassword((value) => !value)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted hover:bg-raised hover:text-ink"
                >
                  {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </Field>
            <Field label="默认数据库" htmlFor="conn-database" hint="可选">
              <input id="conn-database" className={inputClass} value={form.database} onChange={(event) => update("database", event.target.value)} placeholder="opencat_demo" />
            </Field>
            <Field label="SSL 模式" htmlFor="conn-ssl">
              <select id="conn-ssl" className={inputClass} value={form.sslMode} onChange={(event) => update("sslMode", event.target.value as SslMode)}>
                {sslOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="连接超时" htmlFor="conn-timeout" error={errors.connectTimeoutSecs} hint="秒">
              <input id="conn-timeout" inputMode="numeric" className={cn(inputClass, "font-mono")} value={form.connectTimeoutSecs} onChange={(event) => update("connectTimeoutSecs", event.target.value)} />
            </Field>
            <div className="flex items-end pb-1">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-ink">
                <input type="checkbox" checked={form.readOnly} onChange={(event) => update("readOnly", event.target.checked)} className="h-3.5 w-3.5 rounded border-line accent-accent" />
                只读连接（禁止写入）
              </label>
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-[11px] font-medium text-muted">颜色标签</span>
            <div className="flex items-center gap-2">
              {COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  aria-label={`颜色 ${color}`}
                  aria-pressed={form.color === color}
                  onClick={() => update("color", color)}
                  className={cn(
                    "h-6 w-6 rounded-full border-2 transition-transform hover:scale-110",
                    form.color === color ? "border-ink ring-2 ring-accent/30" : "border-transparent",
                  )}
                  style={{ backgroundColor: color }}
                />
              ))}
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}

export default ConnectionModal;
