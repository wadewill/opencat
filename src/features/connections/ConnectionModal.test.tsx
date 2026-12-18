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
