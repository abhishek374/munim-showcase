import { Component, ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  resetKey?: any;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error?: Error;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: undefined });
    }
  }

  render() {
    if (this.state.hasError) {
      // The boundary only covers the page area — the sidebar and top bar stay
      // alive — but the old fallback offered no way OUT, which made a page
      // crash feel like the whole app died. Back and Home both change the
      // route, and resetKey clears the error on any route change, so every
      // button here actually recovers.
      return (
        <div className="p-8 text-center flex flex-col items-center justify-center h-full space-y-4">
          <div className="text-2xl font-bold text-destructive">Something went wrong</div>
          <p className="text-muted-foreground max-w-[420px]">
            This page hit an error. The rest of the app is fine — go back, or head home.
          </p>
          {this.state.error?.message && (
            <p className="text-xs text-muted-foreground font-mono max-w-[420px] break-words">
              {this.state.error.message}
            </p>
          )}
          <div className="flex items-center gap-2">
            <button
              className="px-4 py-2 border border-border text-foreground rounded-md"
              onClick={() => {
                // Clear the error too: the root-level boundary (main.tsx) has
                // no resetKey, so navigation alone would leave it stuck.
                window.history.back();
                this.setState({ hasError: false, error: undefined });
              }}
            >
              Go back
            </button>
            <button
              className="px-4 py-2 border border-border text-foreground rounded-md"
              onClick={() => {
                window.location.href = `${import.meta.env.BASE_URL.replace(/\/$/, '')}/ask`;
              }}
            >
              Home
            </button>
            <button
              className="px-4 py-2 bg-primary text-primary-foreground rounded-md"
              onClick={() => this.setState({ hasError: false, error: undefined })}
            >
              Try again
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
