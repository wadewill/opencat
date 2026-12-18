import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ErrorBoundary } from "./ErrorBoundary";

function ExplodingComponent({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) throw new Error("boom from child");
  return <div>recovered content</div>;
}

describe("ErrorBoundary", () => {
  it("catches a render error and offers non-destructive recovery", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { rerender } = render(
      <ErrorBoundary>
        <ExplodingComponent shouldThrow />
      </ErrorBoundary>,
    );

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("界面遇到了意外错误")).toBeInTheDocument();
    expect(screen.getByText("boom from child")).toBeInTheDocument();

    rerender(
      <ErrorBoundary>
        <ExplodingComponent shouldThrow={false} />
      </ErrorBoundary>,
    );
    fireEvent.click(screen.getByRole("button", { name: "恢复界面" }));
    expect(screen.getByText("recovered content")).toBeInTheDocument();
    consoleSpy.mockRestore();
  });
});
