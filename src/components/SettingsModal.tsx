import React, { useEffect, useRef, useState } from 'react';
import { BrainCircuit, Download, RefreshCw, SlidersHorizontal, Trash2, Upload, X } from 'lucide-react';
import { exportBackupToFile, restoreBackupFromFile } from '../db/backupHelpers';
import { clearAllUserData, updateCalibration } from '../db/database';
import { boardTheme, useBoardTheme } from '../engine/boardTheme';
import { maiaEngine, type MaiaStatus } from '../engine/maiaEngine';
import { notation, useNotationStyle } from '../engine/notation';
import { reanalyzeAllStoredData, type ReanalyzeProgress } from '../engine/reanalyzer';
import { sfx } from '../engine/soundHaptics';
import { stockfish } from '../engine/stockfish';
import type { BrutalCalibration, EngineWorkersPref, MiningMode, SkillProfileRecord } from '../types';

interface SettingsModalProps {
  open: boolean;
  profile: SkillProfileRecord;
  gamesCount?: number;
  momentsCount?: number;
  fsrsCount?: number;
  woodpeckerBoardsCount?: number;
  legacyGamesCount?: number;
  onClose: () => void;
  onRefreshData: () => Promise<void>;
}

const HelpDot: React.FC<{ tip: string }> = ({ tip }) => (
  <span
    title={tip}
    aria-label={tip}
    className="inline-flex h-4 w-4 shrink-0 cursor-help items-center justify-center rounded-full bg-[#212c26] text-[10px] font-semibold text-[#85948b] transition hover:text-[#e8ece6]"
  >
    ?
  </span>
);

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  profile,
  gamesCount = 0,
  momentsCount = 0,
  fsrsCount = 0,
  woodpeckerBoardsCount = 0,
  legacyGamesCount = 0,
  onClose,
  onRefreshData,
}) => {
  const [confirmReset, setConfirmReset] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [maiaStatus, setMaiaStatus] = useState<MaiaStatus>(() => maiaEngine.getStatus());
  const [reanalyzing, setReanalyzing] = useState<ReanalyzeProgress | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const maiaFileInputRef = useRef<HTMLInputElement | null>(null);
  const reanalyzeAbortRef = useRef<AbortController | null>(null);
  const notationStyle = useNotationStyle();
  const activeBoardTheme = useBoardTheme();

  useEffect(() => {
    return () => {
      reanalyzeAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    void maiaEngine.checkCached();
    return maiaEngine.onStatusChange(setMaiaStatus);
  }, [open]);

  useEffect(() => {
    if (!open) {
      setConfirmReset(false);
      setNotice(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !reanalyzing) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, reanalyzing]);

  if (!open) return null;

  const cal = profile.calibration;

  const patchCal = async (patch: Partial<BrutalCalibration>) => {
    sfx.play('toggle');
    await updateCalibration(patch);
    await onRefreshData();
  };

  const handleExport = async () => {
    setNotice(null);
    try {
      const counts = await exportBackupToFile();
      sfx.play('solve');
      setNotice({
        type: 'ok',
        text: `Exported ${counts.games} games, ${counts.fsrsCards} cards`,
      });
    } catch (err) {
      sfx.play('wrong');
      setNotice({ type: 'err', text: err instanceof Error ? err.message : 'Backup failed' });
    }
  };

  const handleRestore = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setNotice(null);
    try {
      const summary = await restoreBackupFromFile(file);
      await onRefreshData();
      sfx.play('solve');
      setNotice({
        type: 'ok',
        text: `Restored ${summary.games} games, ${summary.fsrsCards} cards`,
      });
    } catch (err) {
      sfx.play('wrong');
      setNotice({ type: 'err', text: err instanceof Error ? err.message : 'Restore failed' });
    }
  };

  const handleResetAll = async () => {
    if (!confirmReset) {
      setConfirmReset(true);
      return;
    }
    await clearAllUserData();
    await onRefreshData();
    sfx.play('holdConfirm');
    setConfirmReset(false);
    setNotice({ type: 'ok', text: 'Local data cleared' });
  };

  const handleMaiaFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    sfx.play('toggle');
    await maiaEngine.loadFromLocalFile(file);
  };

  const handleRerunAll = async () => {
    if (reanalyzing) return;
    const totalItems = gamesCount + momentsCount + fsrsCount + woodpeckerBoardsCount;
    if (totalItems === 0) {
      setNotice({ type: 'err', text: 'No stored games, review, or repeat data yet.' });
      return;
    }
    setNotice(null);
    const controller = new AbortController();
    reanalyzeAbortRef.current = controller;
    const mode: MiningMode = profile.calibration.miningMode ?? 'fast';
    setReanalyzing({
      phase: 'games',
      current: 0,
      total: Math.max(1, gamesCount),
      pct: 2,
      status: 'Starting parallel engine pool...',
    });
    try {
      const summary = await reanalyzeAllStoredData(
        mode,
        (progress) => setReanalyzing(progress),
        controller.signal
      );
      await onRefreshData();
      sfx.play('solve');
      setNotice({
        type: 'ok',
        text: `Updated ${summary.gamesUpdated} games · ${summary.momentsUpdated} review · ${summary.fsrsCardsUpdated} repeat · ${summary.woodpeckerBoardsUpdated} sprint`,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        await onRefreshData();
        setNotice({ type: 'err', text: 'Re-analysis cancelled' });
      } else {
        sfx.play('wrong');
        setNotice({
          type: 'err',
          text: err instanceof Error ? err.message : 'Re-analysis failed',
        });
      }
    } finally {
      reanalyzeAbortRef.current = null;
      setReanalyzing(null);
    }
  };

  const stopRerunAll = () => {
    sfx.play('toggle');
    reanalyzeAbortRef.current?.abort();
  };

  const hasStoredData = gamesCount + momentsCount + fsrsCount + woodpeckerBoardsCount > 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0a0e0c]/75 p-4 backdrop-blur-sm"
      onClick={() => {
        if (!reanalyzing) onClose();
      }}
    >
      <div
        className="kyoto-surface max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-[22px] p-4 shadow-[0_28px_72px_rgba(0,0,0,0.62)] sm:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/[0.08] pb-2.5">
          <div className="flex items-center gap-2.5">
            <SlidersHorizontal className="h-4 w-4 text-[#7fb069]" />
            <h2 className="text-base font-semibold text-[#e8ece6]">Settings</h2>
          </div>
          <button
            type="button"
            disabled={Boolean(reanalyzing)}
            onClick={onClose}
            aria-label="Close settings"
            className="flex h-8 w-8 items-center justify-center rounded-full bg-[#212c26] text-[#a8b5ac] transition hover:bg-[#2a3730] hover:text-[#e8ece6] disabled:opacity-35 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-2 divide-y divide-white/[0.06] text-[13px]">
          {/* Board Theme */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Board Theme</span>
              <HelpDot tip="Switch between Bamboo & Slate and classic Green & White squares" />
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  if (activeBoardTheme !== 'bamboo') {
                    sfx.play('toggle');
                    boardTheme.setTheme('bamboo');
                  }
                }}
                className={`flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                  activeBoardTheme === 'bamboo'
                    ? 'bg-[#7fb069] font-semibold text-[#111614]'
                    : 'bg-[#212c26] text-[#c5d1c9] hover:bg-[#2a3730]'
                }`}
              >
                <span className="inline-flex h-3 w-3 overflow-hidden rounded-[3px] ring-1 ring-black/25">
                  <span className="h-full w-1/2 bg-[#d8d3c5]" />
                  <span className="h-full w-1/2 bg-[#6b7a6f]" />
                </span>
                Bamboo
              </button>
              <button
                type="button"
                onClick={() => {
                  if (activeBoardTheme !== 'green') {
                    sfx.play('toggle');
                    boardTheme.setTheme('green');
                  }
                }}
                className={`flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                  activeBoardTheme === 'green'
                    ? 'bg-[#7fb069] font-semibold text-[#111614]'
                    : 'bg-[#212c26] text-[#c5d1c9] hover:bg-[#2a3730]'
                }`}
              >
                <span className="inline-flex h-3 w-3 overflow-hidden rounded-[3px] ring-1 ring-black/25">
                  <span className="h-full w-1/2 bg-[#f2f4ec]" />
                  <span className="h-full w-1/2 bg-[#6f9958]" />
                </span>
                Green
              </button>
            </div>
          </div>

          {/* Move Notation */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Notation</span>
              <HelpDot tip="Visual piece icon + path (♞ g1 → f3) or classic SAN (Nf3)" />
            </div>
            <div className="inline-flex rounded-full bg-[#111614] p-0.5">
              <button
                type="button"
                onClick={() => {
                  if (notationStyle !== 'visual') {
                    sfx.play('toggle');
                    notation.setStyle('visual');
                  }
                }}
                className={`rounded-full px-3 py-1 text-xs font-medium transition cursor-pointer ${
                  notationStyle === 'visual'
                    ? 'bg-[#7fb069] font-semibold text-[#111614]'
                    : 'text-[#a8b5ac] hover:text-[#e8ece6]'
                }`}
              >
                ♞&#xFE0E;→
              </button>
              <button
                type="button"
                onClick={() => {
                  if (notationStyle !== 'san') {
                    sfx.play('toggle');
                    notation.setStyle('san');
                  }
                }}
                className={`rounded-full px-3 py-1 font-mono text-xs font-medium transition cursor-pointer ${
                  notationStyle === 'san'
                    ? 'bg-[#7fb069] font-semibold text-[#111614]'
                    : 'text-[#a8b5ac] hover:text-[#e8ece6]'
                }`}
              >
                SAN
              </button>
            </div>
          </div>

          {/* Review Timer */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Review Timer</span>
              <HelpDot tip="Seconds allowed per blunder position" />
            </div>
            <div className="flex items-center gap-2.5">
              <input
                type="range"
                min={15}
                max={90}
                step={5}
                value={cal.autopsySeconds}
                onChange={(e) => patchCal({ autopsySeconds: Number(e.target.value) })}
                className="w-24 accent-[#7fb069] cursor-pointer"
              />
              <span className="w-9 text-right font-mono text-xs font-semibold text-[#d4b483]">
                {cal.autopsySeconds}s
              </span>
            </div>
          </div>

          {/* Repeat Timer */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Repeat Timer</span>
              <HelpDot tip="Seconds per spaced-transfer puzzle" />
            </div>
            <div className="flex items-center gap-2.5">
              <input
                type="range"
                min={15}
                max={60}
                step={5}
                value={cal.repeatSeconds ?? 25}
                onChange={(e) => patchCal({ repeatSeconds: Number(e.target.value) })}
                className="w-24 accent-[#7fb069] cursor-pointer"
              />
              <span className="w-9 text-right font-mono text-xs font-semibold text-[#d4b483]">
                {cal.repeatSeconds ?? 25}s
              </span>
            </div>
          </div>

          {/* Think Lock */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Think Lock</span>
              <HelpDot tip="Brief board pause before moving to curb impulse blunders" />
            </div>
            <div className="inline-flex rounded-full bg-[#111614] p-0.5">
              {[0, 3, 5, 8].map((sec) => (
                <button
                  key={sec}
                  type="button"
                  onClick={() => patchCal({ thinkLockSeconds: sec })}
                  className={`rounded-full px-2.5 py-1 font-mono text-xs font-medium transition cursor-pointer ${
                    (cal.thinkLockSeconds ?? 0) === sec
                      ? 'bg-[#7fb069] font-semibold text-[#111614]'
                      : 'text-[#a8b5ac] hover:text-[#e8ece6]'
                  }`}
                >
                  {sec === 0 ? 'Off' : `${sec}s`}
                </button>
              ))}
            </div>
          </div>

          {/* Blind Lens */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Blind Lens</span>
              <HelpDot tip="Hide tactic labels until after you move" />
            </div>
            <button
              type="button"
              onClick={() => patchCal({ blindLensMode: !(cal.blindLensMode ?? true) })}
              className={`rounded-full px-3.5 py-1 text-xs font-semibold transition cursor-pointer ${
                (cal.blindLensMode ?? true)
                  ? 'bg-[#7fb069] text-[#111614]'
                  : 'bg-[#212c26] text-[#a8b5ac] hover:bg-[#2a3730]'
              }`}
            >
              {(cal.blindLensMode ?? true) ? 'On' : 'Off'}
            </button>
          </div>

          {/* 2-Candidate Commit */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Candidate Commit</span>
              <HelpDot tip="Tap 2 target squares (or Forced) before moving" />
            </div>
            <button
              type="button"
              onClick={() => patchCal({ commitMode: !(cal.commitMode ?? false) })}
              className={`rounded-full px-3.5 py-1 text-xs font-semibold transition cursor-pointer ${
                (cal.commitMode ?? false)
                  ? 'bg-[#7fb069] text-[#111614]'
                  : 'bg-[#212c26] text-[#a8b5ac] hover:bg-[#2a3730]'
              }`}
            >
              {(cal.commitMode ?? false) ? 'On' : 'Off'}
            </button>
          </div>

          {/* Stockfish Scan Depth */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Scan Depth</span>
              <HelpDot tip="Fast: d13 sweep / d16 MultiPV-5. Deep: d16 sweep / d19 MultiPV-5." />
            </div>
            <div className="inline-flex rounded-full bg-[#111614] p-0.5">
              {(['fast', 'deep'] as MiningMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  disabled={Boolean(reanalyzing)}
                  onClick={() => patchCal({ miningMode: m })}
                  className={`rounded-full px-3 py-1 text-xs font-medium capitalize transition disabled:opacity-40 cursor-pointer ${
                    (cal.miningMode ?? 'fast') === m
                      ? 'bg-[#7fb069] font-semibold text-[#111614]'
                      : 'text-[#a8b5ac] hover:text-[#e8ece6]'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>

          {/* CPU Workers */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>CPU Workers</span>
              <HelpDot tip="Parallel Stockfish workers for game scans (16 MB hash each). On 4 GB iPads, Auto (3) or 4 is safest with Maia-2." />
            </div>
            <div className="inline-flex rounded-full bg-[#111614] p-0.5">
              {(['auto', 2, 3, 4, 6] as EngineWorkersPref[]).map((w) => (
                <button
                  key={String(w)}
                  type="button"
                  disabled={Boolean(reanalyzing)}
                  onClick={() => {
                    stockfish.setWorkerCountPref(w);
                    patchCal({ engineWorkers: w });
                  }}
                  className={`rounded-full px-2.5 py-1 font-mono text-xs font-medium capitalize transition disabled:opacity-40 cursor-pointer ${
                    (cal.engineWorkers ?? 'auto') === w
                      ? 'bg-[#7fb069] font-semibold text-[#111614]'
                      : 'text-[#a8b5ac] hover:text-[#e8ece6]'
                  }`}
                >
                  {w === 'auto' ? 'Auto' : w}
                </button>
              ))}
            </div>
          </div>

          {/* Re-analyze All Stored Data */}
          <div className="space-y-2 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
                <RefreshCw className={`h-3.5 w-3.5 text-[#d4b483] ${reanalyzing ? 'animate-spin' : ''}`} />
                <span>Re-analyze All</span>
                <HelpDot tip="Re-runs deep MultiPV Stockfish (+ Maia-2 if ready) on every game, Review moment, Repeat card, and Sprint board. Preserves all solved states and FSRS schedules." />
              </div>
              {reanalyzing ? (
                <button
                  type="button"
                  onClick={stopRerunAll}
                  className="flex items-center gap-1 rounded-full bg-[#d96b52]/20 px-3 py-1 text-xs font-semibold text-[#f08c75] transition hover:bg-[#d96b52]/30 cursor-pointer"
                >
                  <X className="h-3 w-3" />
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!hasStoredData}
                  onClick={handleRerunAll}
                  className="flex items-center gap-1.5 rounded-full bg-[#7fb069] px-3.5 py-1 text-xs font-semibold text-[#111614] transition hover:brightness-105 disabled:opacity-35 cursor-pointer"
                >
                  Re-run All
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-[#85948b]">
              <span>{gamesCount}g</span>
              <span>·</span>
              <span>{momentsCount} review</span>
              <span>·</span>
              <span>{fsrsCount} repeat</span>
              {woodpeckerBoardsCount > 0 && (
                <>
                  <span>·</span>
                  <span>{woodpeckerBoardsCount} sprint</span>
                </>
              )}
              {legacyGamesCount > 0 && (
                <span className="rounded-full bg-[#d4b483]/18 px-2 py-0.5 font-sans text-[10px] font-semibold text-[#d4b483]">
                  {legacyGamesCount} legacy
                </span>
              )}
            </div>

            {reanalyzing && (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2 font-mono text-[11px] text-[#d4b483]">
                  <span className="truncate">{reanalyzing.status}</span>
                  <span className="shrink-0">{reanalyzing.pct}%</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#111614]">
                  <div
                    className="h-full rounded-full bg-[#7fb069] transition-all duration-150"
                    style={{ width: `${Math.max(3, reanalyzing.pct)}%` }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Gym: Look Ahead Depth */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Look Ahead Depth</span>
              <HelpDot tip="Ply depth to visualize ahead" />
            </div>
            <div className="flex items-center gap-2.5">
              <input
                type="range"
                min={3}
                max={8}
                step={1}
                value={cal.vizPlyDepth}
                onChange={(e) => patchCal({ vizPlyDepth: Number(e.target.value) })}
                className="w-24 accent-[#7fb069] cursor-pointer"
              />
              <span className="w-9 text-right font-mono text-xs font-semibold text-[#d4b483]">
                {cal.vizPlyDepth}
              </span>
            </div>
          </div>

          {/* Gym: Look Ahead Veil */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Look Ahead Veil</span>
              <HelpDot tip="Board visibility while calculating" />
            </div>
            <div className="inline-flex rounded-full bg-[#111614] p-0.5">
              {(
                [
                  { id: 'ghost', label: 'Blur' },
                  { id: 'blind', label: 'Hidden' },
                  { id: 'none', label: 'Clear' },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => patchCal({ vizFogMode: f.id })}
                  className={`rounded-full px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
                    cal.vizFogMode === f.id
                      ? 'bg-[#7fb069] font-semibold text-[#111614]'
                      : 'text-[#a8b5ac] hover:text-[#e8ece6]'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {/* Gym: Spot Loose Timer */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Spot Loose Timer</span>
              <HelpDot tip="Adapts automatically as you drill" />
            </div>
            <div className="flex items-center gap-2.5">
              <input
                type="range"
                min={2.5}
                max={12}
                step={0.5}
                value={cal.radarSeconds}
                onChange={(e) => patchCal({ radarSeconds: Number(e.target.value) })}
                className="w-24 accent-[#7fb069] cursor-pointer"
              />
              <span className="w-9 text-right font-mono text-xs font-semibold text-[#d4b483]">
                {cal.radarSeconds.toFixed(1)}s
              </span>
            </div>
          </div>

          {/* Gym: Trap or Real Timer */}
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
              <span>Trap or Real Timer</span>
              <HelpDot tip="Seconds to judge or punish a trap" />
            </div>
            <div className="flex items-center gap-2.5">
              <input
                type="range"
                min={5}
                max={20}
                step={1}
                value={cal.baitSeconds}
                onChange={(e) => patchCal({ baitSeconds: Number(e.target.value) })}
                className="w-24 accent-[#7fb069] cursor-pointer"
              />
              <span className="w-9 text-right font-mono text-xs font-semibold text-[#d4b483]">
                {cal.baitSeconds}s
              </span>
            </div>
          </div>

          {/* Maia-2 Pack */}
          <div className="space-y-2.5 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium text-[#e8ece6]">
                <BrainCircuit className="h-3.5 w-3.5 text-[#7fb069]" />
                <span>Maia-2 Pack</span>
                <HelpDot tip="Optional offline neural model (~81 MB, browser-cached) for human sparring and move odds" />
              </div>
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                  maiaStatus.state === 'ready'
                    ? 'bg-[#7fb069]/18 text-[#9ad082]'
                    : maiaStatus.state === 'error'
                      ? 'bg-[#d96b52]/18 text-[#f08c75]'
                      : maiaStatus.state === 'downloading' || maiaStatus.state === 'loading'
                        ? 'bg-[#d4b483]/18 text-[#d4b483]'
                        : 'bg-[#212c26] text-[#85948b]'
                }`}
              >
                {maiaStatus.state === 'ready'
                  ? maiaStatus.enabled
                    ? 'Ready'
                    : 'Paused'
                  : maiaStatus.state === 'downloading'
                    ? `${maiaStatus.progressPct}%`
                    : maiaStatus.state === 'loading'
                      ? 'Loading'
                      : maiaStatus.state === 'error'
                        ? 'Error'
                        : maiaStatus.cached
                          ? maiaStatus.enabled
                            ? 'Cached'
                            : 'Paused'
                          : 'Not installed'}
              </span>
            </div>

            {(maiaStatus.state === 'downloading' || maiaStatus.state === 'loading') && (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#111614]">
                <div
                  className="h-full rounded-full bg-[#7fb069] transition-all duration-200"
                  style={{ width: `${Math.max(4, maiaStatus.progressPct)}%` }}
                />
              </div>
            )}

            {maiaStatus.errorMsg && (
              <div className="rounded-xl bg-[#d96b52]/15 px-3 py-1.5 text-xs text-[#f08c75]">
                {maiaStatus.errorMsg}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {!maiaStatus.cached && maiaStatus.state !== 'ready' && (
                  <button
                    type="button"
                    disabled={maiaStatus.state === 'downloading' || maiaStatus.state === 'loading'}
                    onClick={() => {
                      sfx.play('toggle');
                      void maiaEngine.downloadAndInit();
                    }}
                    className="flex items-center gap-1.5 rounded-full bg-[#212c26] px-3 py-1.5 text-xs font-medium text-[#e8ece6] transition hover:bg-[#2a3730] disabled:opacity-45 cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5 text-[#7fb069]" />
                    81 MB
                  </button>
                )}

                <button
                  type="button"
                  disabled={maiaStatus.state === 'downloading' || maiaStatus.state === 'loading'}
                  onClick={() => maiaFileInputRef.current?.click()}
                  className="flex items-center gap-1.5 rounded-full bg-[#212c26] px-3 py-1.5 text-xs font-medium text-[#c5d1c9] transition hover:bg-[#2a3730] hover:text-[#e8ece6] disabled:opacity-45 cursor-pointer"
                >
                  <Upload className="h-3.5 w-3.5" />
                  .onnx
                </button>
                <input
                  ref={maiaFileInputRef}
                  type="file"
                  accept=".onnx,application/octet-stream"
                  onChange={handleMaiaFile}
                  className="hidden"
                />
              </div>

              <div className="flex items-center gap-1.5">
                {maiaStatus.cached && (
                  <button
                    type="button"
                    onClick={() => {
                      sfx.play('toggle');
                      maiaEngine.setEnabled(!maiaStatus.enabled);
                    }}
                    className={`rounded-full px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                      maiaStatus.enabled
                        ? 'bg-[#7fb069] text-[#111614]'
                        : 'bg-[#212c26] text-[#a8b5ac]'
                    }`}
                  >
                    {maiaStatus.enabled ? 'On' : 'Off'}
                  </button>
                )}

                {(maiaStatus.cached || maiaStatus.state === 'ready' || maiaStatus.state === 'error') && (
                  <button
                    type="button"
                    onClick={() => {
                      sfx.play('toggle');
                      void maiaEngine.deleteCachedModel();
                    }}
                    title="Delete cached model"
                    aria-label="Delete cached model"
                    className="flex h-8 w-8 items-center justify-center rounded-full bg-[#d96b52]/15 text-[#f08c75] transition hover:bg-[#d96b52]/25 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Footer: Local Data */}
        {notice && (
          <div
            className={`mt-2 rounded-xl px-3 py-2 text-xs ${
              notice.type === 'ok'
                ? 'bg-[#7fb069]/15 text-[#9ad082]'
                : 'bg-[#d96b52]/15 text-[#f08c75]'
            }`}
          >
            {notice.text}
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleExport}
              className="flex items-center gap-1.5 rounded-full bg-[#212c26] px-3.5 py-2 text-xs font-medium text-[#e8ece6] transition hover:bg-[#2a3730] cursor-pointer"
            >
              <Download className="h-3.5 w-3.5 text-[#7fb069]" />
              Export
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center gap-1.5 rounded-full bg-[#212c26] px-3.5 py-2 text-xs font-medium text-[#e8ece6] transition hover:bg-[#2a3730] cursor-pointer"
            >
              <Upload className="h-3.5 w-3.5 text-[#d4b483]" />
              Restore
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              onChange={handleRestore}
              className="hidden"
            />
          </div>

          <button
            type="button"
            onClick={handleResetAll}
            className={`flex items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-medium transition cursor-pointer ${
              confirmReset
                ? 'bg-[#d96b52] font-semibold text-[#111614]'
                : 'bg-[#d96b52]/15 text-[#f08c75] hover:bg-[#d96b52]/25'
            }`}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {confirmReset ? 'Confirm wipe' : 'Reset'}
          </button>
        </div>
      </div>
    </div>
  );
};
