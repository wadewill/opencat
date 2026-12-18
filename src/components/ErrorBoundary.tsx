import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

interface ErrorBoundaryProps {
  children: ReactNode;
  fallback?: (error: Error, reset: () => void) => ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error("Unexpected render failure"),
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("OpenCat UI recovered from a render error", error, info.componentStack);
  }

  private readonly reset = (): void => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) {
      return this.props.children;
    }
    if (this.props.fallback) {
      return this.props.fallback(error, this.reset);
    }
    return (
      <div className="flex min-h-screen items-center justify-center bg-app p-6 text-ink">
        <section
          role="alert"
          className="w-full max-w-lg rounded-2xl border border-line bg-surface p-8 shadow-xl"
        >
          <div className="mb-4 flex items-center gap-3 text-danger">
            <AlertTriangle aria-hidden="true" size={24} />
            <h1 className="text-lg font-semibold">界面遇到了意外错误</h1>
          </div>
          <p className="mb-4 text-sm leading-6 text-muted">
            当前视图已安全停止渲染，你的数据不会因此丢失。可以尝试恢复界面，或重新载入应用。
          </p>
          <pre className="mb-6 max-h-40 overflow-auto rounded-lg bg-raised p-3 font-mono text-xs text-muted">
            {error.message}
          </pre>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={this.reset}
              className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-fg transition-opacity hover:opacity-90"
            >
              <RotateCcw aria-hidden="true" size={16} />
              恢复界面
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-lg border border-line px-4 py-2 text-sm font-medium text-ink hover:bg-raised"
            >
              重新载入
            </button>
          </div>
        </section>
      </div>
    );
  }
}

export default ErrorBoundary;
