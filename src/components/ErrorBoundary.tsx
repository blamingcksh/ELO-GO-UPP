import React from 'react';
import { AlertTriangle, RotateCcw, Trash2 } from 'lucide-react';
import { clearAllUserData } from '../db/database';

interface ErrorBoundaryState {
  error: Error | null;
  resetting: boolean;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null, resetting: false };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  private handleReload = () => {
    window.location.reload();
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

    return (
      <div className="flex min-h-screen items-center justify-center bg-[#120e0b] p-6 text-[#eae0ce]">
        <div className="salon-card w-full max-w-md space-y-4 rounded-sm p-6">
          <div className="flex items-center gap-3">
            <AlertTriangle className="h-5 w-5 shrink-0 text-[#e58982]" />
            <h1 className="font-serif text-xl font-semibold text-[#f4ead8]">
              Something went wrong
            </h1>
          </div>

          <p className="text-xs leading-relaxed text-[#b7a690]">
            The app hit an unexpected error. Try reloading first; if a corrupted local record caused
            this, reset local data below.
          </p>

          <pre className="salon-inset max-h-32 overflow-auto rounded-sm p-3 font-mono text-[11px] text-[#e58982]">
            {this.state.error.message || 'Unknown error'}
          </pre>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={this.state.resetting}
              onClick={this.handleResetData}
              className="flex items-center gap-1.5 rounded-sm border border-[#a6342f]/45 bg-[#a6342f]/15 px-3 py-1.5 text-xs font-medium text-[#e58982] transition hover:bg-[#a6342f]/25 disabled:opacity-50 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {this.state.resetting ? 'Resetting...' : 'Reset Local Data'}
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              className="flex items-center gap-1.5 rounded-sm bg-[#c8a15a] px-3.5 py-1.5 text-xs font-semibold text-[#140f0b] transition hover:bg-[#d9b672] cursor-pointer"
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
