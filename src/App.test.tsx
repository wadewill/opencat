import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { App } from "./App";
import { resetIpcTransport } from "./api/client";

afterEach(() => {
  resetIpcTransport();
  window.localStorage.clear();
  document.documentElement.dataset.theme = "light";
});

describe("OpenCat shell", () => {
  it("renders the scaffold heading and switches theme", () => {
    render(<App />);

    expect(screen.getByRole("heading", { name: "OpenCat 已就绪" })).toBeInTheDocument();

    const themeButton = screen.getByRole("button", { name: /切换到.*主题/ });
    fireEvent.click(themeButton);

    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(screen.getByRole("button", { name: "切换到浅色主题" })).toBeInTheDocument();
  });
});
