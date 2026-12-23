import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { Modal } from "./Modal";

function NestedHarness({ onOuterClose }: { onOuterClose: () => void }) {
  const [innerOpen, setInnerOpen] = useState(true);
  return (
    <Modal open title="外层层" onClose={onOuterClose} testId="outer">
      <button type="button">外层按钮</button>
      <Modal open={innerOpen} title="内层层" onClose={() => setInnerOpen(false)} testId="inner">
        <button type="button">内层按钮</button>
        <button type="button" onClick={() => setInnerOpen(false)}>关闭内层</button>
      </Modal>
    </Modal>
  );
}

describe("Modal accessibility", () => {
  it("traps Tab focus, restores focus on close, and handles Escape only for the topmost dialog", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "打开触发按钮";
    document.body.appendChild(trigger);
    trigger.focus();

    const onOuterClose = vi.fn();
    const onClose = vi.fn();
    const { rerender } = render(
      <Modal open title="测试对话框" subtitle="副标题" onClose={onClose} testId="modal">
        <button type="button">第一个</button>
        <button type="button">第二个</button>
      </Modal>,
    );
    const dialog = screen.getByRole("dialog", { name: "测试对话框" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleName("测试对话框");
    expect(document.body.style.overflow).toBe("hidden");

    // Focus moves into the dialog after the initial timer.
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    // Tab cycles from the last focusable element back to the first.
    const buttons = Array.from(dialog.querySelectorAll("button"));
    const first = buttons[0]!;
    const last = buttons[buttons.length - 1]!;
    last.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    first.focus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <Modal open={false} title="测试对话框" subtitle="副标题" onClose={onClose} testId="modal">
        <button type="button">第一个</button>
      </Modal>,
    );
    expect(document.body.style.overflow).toBe("");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    trigger.remove();

    // Nested dialogs: only the topmost handles Escape.
    render(<NestedHarness onOuterClose={onOuterClose} />);
    const inner = screen.getByTestId("inner");
    expect(screen.getByTestId("outer")).toBeInTheDocument();
    expect(inner).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("inner")).not.toBeInTheDocument());
    expect(screen.getByTestId("outer")).toBeInTheDocument();
    expect(onOuterClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOuterClose).toHaveBeenCalledTimes(1);
  });
});

describe("Modal focus restore timer cleanup", () => {
  it("does not restore focus after the modal unmounts before its restore timer drains", () => {
    vi.useFakeTimers();
    try {
      const trigger = document.createElement("button");
      document.body.appendChild(trigger);
      trigger.focus();
      const { rerender, unmount } = render(
        <Modal open title="焦点测试" onClose={() => undefined}>
          <button type="button">按钮</button>
        </Modal>,
      );
      vi.runAllTimers();
      rerender(<Modal open={false} title="焦点测试" onClose={() => undefined}><button type="button">按钮</button></Modal>);
      unmount();
      vi.runAllTimers();
      expect(document.activeElement).not.toBe(trigger);
      trigger.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
