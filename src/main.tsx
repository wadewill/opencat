import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import { isTauriRuntime, setMockIpcHandler } from "./api/client";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./index.css";

/**
 * In a packaged build the mock server is never used, so it is loaded lazily and
 * stays out of the main chunk (~90 KB of demo fixtures and handlers).
 */
async function installMockTransportWhenNeeded(): Promise<void> {
  if (isTauriRuntime()) return;
  const { mockServer } = await import("./api/mockServer");
  setMockIpcHandler((command, request) => mockServer(command, request));
}

const container = document.getElementById("root");

if (container) {
  createRoot(container).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
}

void installMockTransportWhenNeeded();
