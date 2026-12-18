import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import { isTauriRuntime, setMockIpcHandler } from "./api/client";
import { mockServer } from "./api/mockServer";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./index.css";

if (!isTauriRuntime()) {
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
