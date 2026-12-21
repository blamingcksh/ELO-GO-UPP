import React, { useEffect, useRef, useState } from 'react';
import { BrainCircuit, Download, SlidersHorizontal, Trash2, Upload, X } from 'lucide-react';
import { exportBackupToFile, restoreBackupFromFile } from '../db/backupHelpers';
import {
  clearAllUserData,
  updateCalibration,
} from '../db/database';
import { maiaEngine, type MaiaStatus } from '../engine/maiaEngine';
import { notation, useNotationStyle } from '../engine/notation';
import { sfx } from '../engine/soundHaptics';
import type { BrutalCalibration, MiningMode, SkillProfileRecord } from '../types';

interface SettingsModalProps {
  open: boolean;
  profile: SkillProfileRecord;
  onClose: () => void;
  onRefreshData: () => Promise<void>;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  profile,
  onClose,
  onRefreshData,
}) => {
  const [confirmReset, setConfirmReset] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [maiaStatus, setMaiaStatus] = useState<MaiaStatus>(() => maiaEngine.getStatus());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const maiaFileInputRef = useRef<HTMLInputElement | null>(null);
  const notationStyle = useNotationStyle();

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
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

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
        text: `Exported ${counts.games} games & ${counts.fsrsCards} cards.`,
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
        text: `Restored ${summary.games} games, ${summary.fsrsCards} cards.`,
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
    setNotice({ type: 'ok', text: 'All local games, cards, and stats cleared.' });
  };

  const handleMaiaFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    sfx.play('toggle');
    await maiaEngine.loadFromLocalFile(file);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Training Settings"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0c0907]/80 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="salon-card max-h-[88vh] w-full max-w-lg overflow-y-auto rounded-sm p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[#c8a15a]/15 pb-3">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-[#c8a15a]" />
            <h2 className="font-serif text-xl font-semibold text-[#f4ead8]">Settings</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="flex h-7 w-7 items-center justify-center rounded-sm text-[#8a7a67] transition hover:bg-[#241c16] hover:text-[#f4ead8] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 space-y-5 text-xs">
          {/* Review Settings */}
          <div className="space-y-3">
            <div className="font-medium tracking-wide text-[#c8a15a]">Review &amp; Display</div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[#eae0ce]">Move notation</div>
                <div className="text-[11px] text-[#8a7a67]">
                  Piece icon + path (♞&#xFE0E; g1 → f3) or classic (Nf3)
                </div>
              </div>
              <div className="inline-flex shrink-0 rounded-sm border border-[#c8a15a]/20 bg-[#120e0b] p-0.5">
                <button
                  type="button"
                  onClick={() => {
                    if (notationStyle !== 'visual') {
                      sfx.play('toggle');
                      notation.setStyle('visual');
                    }
                  }}
                  className={`rounded-xs px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                    notationStyle === 'visual'
                      ? 'bg-[#2a2018] text-[#dfbe7a]'
                      : 'text-[#8a7a67] hover:text-[#dfd2bc]'
                  }`}
                >
                  Visual
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (notationStyle !== 'san') {
                      sfx.play('toggle');
                      notation.setStyle('san');
                    }
                  }}
                  className={`rounded-xs px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                    notationStyle === 'san'
                      ? 'bg-[#2a2018] text-[#dfbe7a]'
                      : 'text-[#8a7a67] hover:text-[#dfd2bc]'
                  }`}
                >
                  Classic (SAN)
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[#eae0ce]">Review timer</div>
                <div className="text-[11px] text-[#8a7a67]">Seconds per blunder position</div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={15}
                  max={90}
                  step={5}
                  value={cal.autopsySeconds}
                  onChange={(e) => patchCal({ autopsySeconds: Number(e.target.value) })}
                  className="w-24 accent-[#c8a15a] cursor-pointer"
                />
                <span className="w-9 text-right font-mono text-[#dfbe7a]">{cal.autopsySeconds}s</span>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[#eae0ce]">Repeat timer</div>
                <div className="text-[11px] text-[#8a7a67]">Seconds per repeat puzzle</div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={15}
                  max={60}
                  step={5}
                  value={cal.repeatSeconds ?? 25}
                  onChange={(e) => patchCal({ repeatSeconds: Number(e.target.value) })}
                  className="w-24 accent-[#c8a15a] cursor-pointer"
                />
                <span className="w-9 text-right font-mono text-[#dfbe7a]">{cal.repeatSeconds ?? 25}s</span>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[#eae0ce]">Think Lock pause</div>
                <div className="text-[11px] text-[#8a7a67]">Freeze board briefly to curb impulse moves</div>
              </div>
              <div className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#120e0b] p-0.5">
                {[0, 3, 5, 8].map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    onClick={() => patchCal({ thinkLockSeconds: sec })}
                    className={`rounded-xs px-2 py-1 font-mono text-[11px] transition cursor-pointer ${
                      (cal.thinkLockSeconds ?? 0) === sec
                        ? 'bg-[#2a2018] text-[#dfbe7a]'
                        : 'text-[#8a7a67] hover:text-[#dfd2bc]'
                    }`}
                  >
                    {sec === 0 ? 'Off' : `${sec}s`}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[#eae0ce]">Blind Lens mode</div>
                <div className="text-[11px] text-[#8a7a67]">Hide tactic hints until after you move</div>
              </div>
              <button
                type="button"
                onClick={() => patchCal({ blindLensMode: !(cal.blindLensMode ?? true) })}
                className={`rounded-sm border px-3 py-1 font-medium transition cursor-pointer ${
                  (cal.blindLensMode ?? true)
                    ? 'border-[#c8a15a]/45 bg-[#c8a15a]/15 text-[#dfbe7a]'
                    : 'border-[#c8a15a]/20 bg-[#120e0b] text-[#8a7a67]'
                }`}
              >
                {(cal.blindLensMode ?? true) ? 'Blind (On)' : 'Guided (Off)'}
              </button>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[#eae0ce]">2-Candidate Commit</div>
                <div className="text-[11px] text-[#8a7a67]">
                  Mark 2 candidate squares (or Forced) before moving to curb impulse
                </div>
              </div>
              <button
                type="button"
                onClick={() => patchCal({ commitMode: !(cal.commitMode ?? false) })}
                className={`rounded-sm border px-3 py-1 font-medium transition cursor-pointer ${
                  (cal.commitMode ?? false)
                    ? 'border-[#c8a15a]/45 bg-[#c8a15a]/15 text-[#dfbe7a]'
                    : 'border-[#c8a15a]/20 bg-[#120e0b] text-[#8a7a67]'
                }`}
              >
                {(cal.commitMode ?? false) ? 'On' : 'Off'}
              </button>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[#eae0ce]">Stockfish scan depth</div>
                <div className="text-[11px] text-[#8a7a67]">Fast for mobile, Deep for multi-move lines</div>
              </div>
              <div className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#120e0b] p-0.5">
                {(['fast', 'deep'] as MiningMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => patchCal({ miningMode: m })}
                    className={`rounded-xs px-2.5 py-1 text-[11px] capitalize transition cursor-pointer ${
                      (cal.miningMode ?? 'fast') === m
                        ? 'bg-[#2a2018] text-[#dfbe7a]'
                        : 'text-[#8a7a67] hover:text-[#dfd2bc]'
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Gym Settings */}
          <div className="space-y-3 border-t border-[#c8a15a]/12 pt-4">
            <div className="font-medium tracking-wide text-[#c8a15a]">Cognitive Gym</div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[#eae0ce]">Look Ahead depth</div>
                <div className="text-[11px] text-[#8a7a67]">Steps to picture ahead</div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={3}
                  max={8}
                  step={1}
                  value={cal.vizPlyDepth}
                  onChange={(e) => patchCal({ vizPlyDepth: Number(e.target.value) })}
                  className="w-24 accent-[#c8a15a] cursor-pointer"
                />
                <span className="w-9 text-right font-mono text-[#dfbe7a]">{cal.vizPlyDepth}</span>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[#eae0ce]">Look Ahead veil</div>
                <div className="text-[11px] text-[#8a7a67]">Visual obstruction while calculating</div>
              </div>
              <div className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#120e0b] p-0.5">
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
                    className={`rounded-xs px-2.5 py-1 text-[11px] transition cursor-pointer ${
                      cal.vizFogMode === f.id
                        ? 'bg-[#2a2018] text-[#dfbe7a]'
                        : 'text-[#8a7a67] hover:text-[#dfd2bc]'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[#eae0ce]">Spot Loose timer</div>
                <div className="text-[11px] text-[#8a7a67]">Also adapts automatically as you drill</div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={2.5}
                  max={12}
                  step={0.5}
                  value={cal.radarSeconds}
                  onChange={(e) => patchCal({ radarSeconds: Number(e.target.value) })}
                  className="w-24 accent-[#c8a15a] cursor-pointer"
                />
                <span className="w-9 text-right font-mono text-[#dfbe7a]">
                  {cal.radarSeconds.toFixed(1)}s
                </span>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[#eae0ce]">Trap or Real timer</div>
                <div className="text-[11px] text-[#8a7a67]">Seconds to judge or punish a trap</div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={5}
                  max={20}
                  step={1}
                  value={cal.baitSeconds}
                  onChange={(e) => patchCal({ baitSeconds: Number(e.target.value) })}
                  className="w-24 accent-[#c8a15a] cursor-pointer"
                />
                <span className="w-9 text-right font-mono text-[#dfbe7a]">{cal.baitSeconds}s</span>
              </div>
            </div>
          </div>

          {/* Human AI Pack (Maia-2) */}
          <div className="space-y-3 border-t border-[#c8a15a]/12 pt-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium tracking-wide text-[#c8a15a]">
                <BrainCircuit className="h-3.5 w-3.5" />
                <span>Human AI Pack (Maia-2)</span>
              </div>
              <span
                className={`rounded-xs border px-2 py-0.5 text-[10px] font-medium ${
                  maiaStatus.state === 'ready'
                    ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                    : maiaStatus.state === 'error'
                      ? 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]'
                      : maiaStatus.state === 'downloading' || maiaStatus.state === 'loading'
                        ? 'border-[#c8a15a]/45 bg-[#c8a15a]/15 text-[#dfbe7a]'
                        : 'border-[#c8a15a]/20 bg-[#120e0b] text-[#8a7a67]'
                }`}
              >
                {maiaStatus.state === 'ready'
                  ? maiaStatus.enabled
                    ? 'Ready'
                    : 'Paused'
                  : maiaStatus.state === 'downloading'
                    ? `Downloading ${maiaStatus.progressPct}%`
                    : maiaStatus.state === 'loading'
                      ? 'Initializing...'
                      : maiaStatus.state === 'error'
                        ? 'Error'
                        : 'Not installed'}
              </span>
            </div>

            <div className="text-[11px] text-[#8a7a67]">
              Optional offline neural model (~81 MB, cached in browser) for human-like sparring,
              realistic traps, and post-solve human move odds. Never downloads automatically.
            </div>

            {(maiaStatus.state === 'downloading' || maiaStatus.state === 'loading') && (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#120e0b]">
                <div
                  className="h-full bg-[#c8a15a] transition-all duration-200"
                  style={{ width: `${Math.max(4, maiaStatus.progressPct)}%` }}
                />
              </div>
            )}

            {maiaStatus.errorMsg && (
              <div className="rounded-sm border border-[#a6342f]/40 bg-[#a6342f]/12 px-2.5 py-1.5 text-[11px] text-[#e58982]">
                {maiaStatus.errorMsg}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {maiaStatus.state !== 'ready' && (
                  <button
                    type="button"
                    disabled={maiaStatus.state === 'downloading' || maiaStatus.state === 'loading'}
                    onClick={() => {
                      sfx.play('toggle');
                      void maiaEngine.downloadAndInit();
                    }}
                    className="flex items-center gap-1.5 rounded-sm border border-[#c8a15a]/35 bg-[#c8a15a]/15 px-3 py-1.5 text-xs font-medium text-[#dfbe7a] transition hover:bg-[#c8a15a]/25 disabled:opacity-45 cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download (~81 MB)
                  </button>
                )}

                <button
                  type="button"
                  disabled={maiaStatus.state === 'downloading' || maiaStatus.state === 'loading'}
                  onClick={() => maiaFileInputRef.current?.click()}
                  className="flex items-center gap-1.5 rounded-sm border border-[#c8a15a]/25 bg-[#140f0b] px-3 py-1.5 text-xs font-medium text-[#d4c4ac] hover:border-[#c8a15a]/50 hover:text-[#f4ead8] disabled:opacity-45 cursor-pointer"
                >
                  <Upload className="h-3.5 w-3.5 text-[#c8a15a]" />
                  Load .onnx
                </button>
                <input
                  ref={maiaFileInputRef}
                  type="file"
                  accept=".onnx,application/octet-stream"
                  onChange={handleMaiaFile}
                  className="hidden"
                />
              </div>

              <div className="flex items-center gap-2">
                {maiaStatus.cached && (
                  <button
                    type="button"
                    onClick={() => {
                      sfx.play('toggle');
                      maiaEngine.setEnabled(!maiaStatus.enabled);
                    }}
                    className={`rounded-sm border px-2.5 py-1.5 text-xs font-medium transition cursor-pointer ${
                      maiaStatus.enabled
                        ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                        : 'border-[#c8a15a]/20 bg-[#120e0b] text-[#8a7a67]'
                    }`}
                  >
                    {maiaStatus.enabled ? 'Enabled' : 'Disabled'}
                  </button>
                )}

                {(maiaStatus.cached || maiaStatus.state === 'ready' || maiaStatus.state === 'error') && (
                  <button
                    type="button"
                    onClick={() => {
                      sfx.play('toggle');
                      void maiaEngine.deleteCachedModel();
                    }}
                    className="flex items-center gap-1 rounded-sm border border-[#a6342f]/35 bg-[#a6342f]/12 px-2.5 py-1.5 text-xs font-medium text-[#e58982] hover:bg-[#a6342f]/25 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete Cache
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Data & Backup */}
          <div className="space-y-3 border-t border-[#c8a15a]/12 pt-4">
            <div className="font-medium tracking-wide text-[#c8a15a]">Local Data (IndexedDB)</div>

            {notice && (
              <div
                className={`rounded-sm border px-3 py-2 text-xs ${
                  notice.type === 'ok'
                    ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                    : 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]'
                }`}
              >
                {notice.text}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleExport}
                  className="flex items-center gap-1.5 rounded-sm border border-[#c8a15a]/25 bg-[#140f0b] px-3 py-1.5 text-xs font-medium text-[#d4c4ac] hover:border-[#c8a15a]/50 hover:text-[#f4ead8] cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5 text-[#c8a15a]" />
                  Export JSON
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex items-center gap-1.5 rounded-sm border border-[#c8a15a]/25 bg-[#140f0b] px-3 py-1.5 text-xs font-medium text-[#d4c4ac] hover:border-[#c8a15a]/50 hover:text-[#f4ead8] cursor-pointer"
                >
                  <Upload className="h-3.5 w-3.5 text-[#c8a15a]" />
                  Restore JSON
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
                className={`flex items-center gap-1.5 rounded-sm border px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                  confirmReset
                    ? 'border-[#a6342f] bg-[#a6342f]/30 text-[#f7efe0]'
                    : 'border-[#a6342f]/35 bg-[#a6342f]/12 text-[#e58982] hover:bg-[#a6342f]/25'
                }`}
              >
                <Trash2 className="h-3.5 w-3.5" />
                {confirmReset ? 'Click again to wipe' : 'Reset Data'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
