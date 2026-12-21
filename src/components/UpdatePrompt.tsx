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
      className="fixed right-4 bottom-24 left-4 z-50 mx-auto max-w-sm lg:right-6 lg:bottom-6 lg:left-auto lg:mx-0"
    >
      <div className="kyoto-dock flex items-center justify-between gap-3 rounded-2xl px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[#7fb069] shadow-[0_0_8px_rgba(127,176,105,0.8)] animate-pulse" />
            <span className="text-sm font-semibold text-[#e8ece6]">Update ready</span>
            {update.commit && update.commit !== 'local' && (
              <span className="rounded-full bg-[#111614] px-2 py-0.5 font-mono text-[10px] text-[#d4b483]">
                {update.commit}
              </span>
            )}
          </div>
          {update.message && (
            <div className="mt-0.5 truncate pl-4 text-[11px] text-[#85948b]">
              {update.message}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={refreshing}
            onClick={applyUpdate}
            className="flex items-center gap-1.5 rounded-full bg-[#7fb069] px-3 py-1.5 text-xs font-semibold text-[#111614] transition hover:brightness-105 disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            {refreshing ? 'Loading' : 'Refresh'}
          </button>
          <button
            type="button"
            onClick={dismiss}
            aria-label="Dismiss update"
            title="Later"
            className="flex h-7 w-7 items-center justify-center rounded-full text-[#85948b] transition hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
