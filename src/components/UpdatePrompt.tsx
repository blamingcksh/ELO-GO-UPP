import React from 'react';
import { RefreshCw, X } from 'lucide-react';
import { useBuildUpdate } from '../hooks/useBuildUpdate';

export const UpdatePrompt: React.FC = () => {
  const { update, refreshing, applyUpdate, dismiss } = useBuildUpdate();

  if (!update) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed right-4 bottom-20 left-4 z-50 mx-auto max-w-sm lg:right-6 lg:bottom-6 lg:left-auto lg:mx-0"
    >
      <div className="salon-card flex items-center justify-between gap-3 rounded-sm border border-[#c8a15a]/45 px-4 py-3 shadow-[0_18px_48px_rgba(0,0,0,0.75)]">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[#c8a15a] shadow-[0_0_8px_rgba(200,161,90,0.8)] animate-pulse" />
            <span className="font-serif text-sm font-semibold text-[#f4ead8]">
              New update ready
            </span>
            {update.commit && update.commit !== 'local' && (
              <span className="rounded-xs border border-[#c8a15a]/25 bg-[#140f0b]/80 px-1.5 py-0.5 font-mono text-[10px] text-[#dfbe7a]">
                {update.commit}
              </span>
            )}
          </div>
          {update.message && (
            <div className="mt-0.5 truncate pl-4 text-[11px] text-[#9e8f7b]">
              {update.message}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={refreshing}
            onClick={applyUpdate}
            className="flex items-center gap-1.5 rounded-sm bg-[#c8a15a] px-3 py-1.5 text-xs font-semibold text-[#140f0b] transition hover:bg-[#d9b672] disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            {refreshing ? 'Loading' : 'Refresh'}
          </button>
          <button
            type="button"
            onClick={dismiss}
            aria-label="Dismiss update"
            title="Later"
            className="flex h-7 w-7 items-center justify-center rounded-sm text-[#8a7a67] transition hover:bg-[#241c16] hover:text-[#f4ead8] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
