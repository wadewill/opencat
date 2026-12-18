import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ipc, resetIpcTransport, setMockIpcHandler } from "../../api/client";
import { resetMockServerState, mockServer } from "../../api/mockServer";
import { useAppStore } from "../../stores/useAppStore";
import { useConnectionStore } from "../../stores/useConnectionStore";
import { ConnectionModal } from "./ConnectionModal";

beforeEach(() => {
  resetMockServerState();
  setMockIpcHandler((command, request) => mockServer(command, request));
  useConnectionStore.setState({ connections: [], selectedConnectionId: null });
  useAppStore.setState({ toasts: [], activityLogs: [] });
});

afterEach(() => {
  resetIpcTransport();
});

describe("ConnectionModal", () => {
  it("validates required fields and port range before submitting", async () => {
    const saveSpy = vi.spyOn(ipc, "saveConnection");
    render(<ConnectionModal open mode="create" onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "保存连接" }));
    expect(screen.getAllByText("请输入连接名称").length).toBeGreaterThan(0);
    expect(screen.queryByText("请输入主机地址")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/连接名称/), { target: { value: "测试连接" } });
    fireEvent.change(screen.getByLabelText(/主机地址/), { target: { value: "127.0.0.1" } });
    fireEvent.change(screen.getByLabelText(/端口/), { target: { value: "70000" } });
    fireEvent.click(screen.getByRole("button", { name: "保存连接" }));

    expect(screen.getByText("端口必须是 1–65535 之间的整数")).toBeInTheDocument();
    expect(saveSpy).not.toHaveBeenCalled();
    saveSpy.mockRestore();
  });

  it("shows success and error feedback from Test Connection", async () => {
    render(<ConnectionModal open mode="create" onClose={() => undefined} />);
    fireEvent.change(screen.getByLabelText(/连接名称/), { target: { value: "测试连接" } });

    fireEvent.click(screen.getByRole("button", { name: /测试连接/ }));
    await screen.findByText("MySQL 8.4.2 · 8ms");

    fireEvent.change(screen.getByLabelText(/主机地址/), { target: { value: "invalid-host" } });
    fireEvent.click(screen.getByRole("button", { name: /测试连接/ }));
    await screen.findByText(/CONNECTION_FAILED/);
    expect(screen.getByText(/mysqlErrno 2003/)).toBeInTheDocument();
  });

  it("dispatches Save Connection with the normalized payload", async () => {
    const onSaved = vi.fn();
    render(<ConnectionModal open mode="create" onClose={() => undefined} onSaved={onSaved} />);

    fireEvent.change(screen.getByLabelText(/连接名称/), { target: { value: "新连接" } });
    fireEvent.change(screen.getByLabelText(/默认数据库/), { target: { value: "opencat_demo" } });
    fireEvent.change(screen.getByLabelText(/^密码$/), { target: { value: "s3cret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存连接" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onSaved.mock.calls[0]?.[0]).toMatchObject({
      name: "新连接",
      host: "127.0.0.1",
      port: 3306,
      username: "root",
      database: "opencat_demo",
      sslMode: "preferred",
    });
    expect(useConnectionStore.getState().connections.some((item) => item.name === "新连接")).toBe(true);
  });
});

describe("ConnectionModal configuration loading races", () => {
  it("resets loading on open/close and ignores stale edit responses after switching to create", async () => {
    const list = await ipc.listConnections();
    const target = list.find((item) => item.id === "conn-local")!;
    let resolveConfig: ((value: Awaited<ReturnType<typeof ipc.getConnection>>) => void) | null = null;
    const pending = new Promise<Awaited<ReturnType<typeof ipc.getConnection>>>((resolve) => {
      resolveConfig = resolve;
    });
    const getSpy = vi.spyOn(ipc, "getConnection").mockReturnValue(pending);

    const { rerender } = render(<ConnectionModal open mode="edit" connection={target} onClose={() => undefined} />);
    expect(screen.getByText("正在读取连接配置…")).toBeInTheDocument();

    // Interrupt by switching to create mode; the spinner must clear even while
    // the stale request is still pending.
    rerender(<ConnectionModal open mode="create" connection={null} onClose={() => undefined} />);
    expect(screen.queryByText("正在读取连接配置…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存连接" })).not.toBeDisabled();

    // A stale response resolving later must not overwrite the create form.
    (resolveConfig as ((value: Awaited<ReturnType<typeof ipc.getConnection>>) => void) | null)?.({
      id: "conn-local",
      name: "STALE SERVER NAME",
      host: "stale-host",
      port: 3306,
      username: "stale-user",
      password: "stale-pass",
      database: "stale_db",
      sslMode: "disabled",
      connectTimeoutSecs: 3,
      readOnly: false,
      color: null,
    });
    await waitFor(() => expect(screen.queryByText("正在读取连接配置…")).not.toBeInTheDocument());
    expect(screen.queryByDisplayValue("STALE SERVER NAME")).not.toBeInTheDocument();

    // Close and reopen must also reset loading and allow a new request.
    rerender(<ConnectionModal open mode="edit" connection={target} onClose={() => undefined} />);
    expect(screen.getByText("正在读取连接配置…")).toBeInTheDocument();
    rerender(<ConnectionModal open={false} mode="edit" connection={target} onClose={() => undefined} />);
    rerender(<ConnectionModal open mode="create" connection={null} onClose={() => undefined} />);
    expect(screen.queryByText("正在读取连接配置…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存连接" })).not.toBeDisabled();
    getSpy.mockRestore();
  });
});
