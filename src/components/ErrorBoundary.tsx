import React from 'react';
import { AlertTriangle, RotateCcw, Trash2 } from 'lucide-react';
import { clearAllUserData } from '../db/database';

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  inline?: boolean;
  scopeName?: string;
  resetKey?: string | number;
  onRecover?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
  resetting: boolean;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null, resetting: false };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null, resetting: false });
    }
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleRetry = () => {
    this.setState({ error: null, resetting: false });
    this.props.onRecover?.();
  };

  private handleResetData = async () => {
    this.setState({ resetting: true });
    try {
      await clearAllUserData();
    } catch {
      // ignore DB cleanup error before reload
    }
    window.location.reload();
  };

  render() {
    if (!this.state.error) {
      return this.props.children;
    }

    if (this.props.inline) {
      return (
        <div className="mx-auto flex min-h-[50vh] w-full max-w-lg items-center justify-center p-4 text-[#e8ece6]">
          <div className="kyoto-surface w-full space-y-4 p-6">
            <div className="flex items-center gap-3">
              <AlertTriangle className="h-5 w-5 shrink-0 text-[#d96b52]" />
              <h2 className="text-lg font-semibold text-[#e8ece6]">
                {this.props.scopeName ? `${this.props.scopeName} hit an error` : 'View hit an error'}
              </h2>
            </div>

            <pre className="kyoto-inset max-h-32 overflow-auto p-3 font-mono text-[11px] text-[#f08c75]">
              {this.state.error.message || 'Unknown error'}
            </pre>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={this.handleReload}
                className="rounded-full bg-[#212c26] px-4 py-2 text-xs font-medium text-[#e8ece6] transition hover:bg-[#2a3730] cursor-pointer"
              >
                Reload
              </button>
              <button
                type="button"
                onClick={this.handleRetry}
                className="flex items-center gap-1.5 rounded-full bg-[#7fb069] px-4 py-2 text-xs font-semibold text-[#111614] transition hover:brightness-105 cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Retry
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="flex min-h-screen items-center justify-center bg-[#111614] p-6 text-[#e8ece6]">
        <div className="kyoto-surface w-full max-w-md space-y-4 p-6">
          <div className="flex items-center gap-3">
            <AlertTriangle className="h-5 w-5 shrink-0 text-[#d96b52]" />
            <h1 className="text-lg font-semibold text-[#e8ece6]">Something went wrong</h1>
          </div>

          <pre className="kyoto-inset max-h-32 overflow-auto p-3 font-mono text-[11px] text-[#f08c75]">
            {this.state.error.message || 'Unknown error'}
          </pre>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={this.state.resetting}
              onClick={this.handleResetData}
              className="flex items-center gap-1.5 rounded-full bg-[#d96b52]/18 px-3.5 py-2 text-xs font-medium text-[#f08c75] transition hover:bg-[#d96b52]/28 disabled:opacity-50 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {this.state.resetting ? 'Resetting' : 'Reset Data'}
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              className="flex items-center gap-1.5 rounded-full bg-[#7fb069] px-4 py-2 text-xs font-semibold text-[#111614] transition hover:brightness-105 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reload
            </button>
          </div>
        </div>
      </div>
    );
  }
}
