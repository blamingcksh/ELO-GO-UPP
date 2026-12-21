import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Brain,
  Crosshair,
  Download,
  Flame,
  Layers,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { exportBackupToFile, restoreBackupFromFile } from '../db/backupHelpers';
import {
  deleteGameAndMoments,
  updateCalibration,
} from '../db/database';
import {
  importFromChessCom,
  importFromLichess,
  importFromPgnText,
  importSampleGames,
  type SyncOptions,
  type SyncResult,
} from '../engine/importer';
import { mineGamesDeepAutopsy, type MineProgress } from '../engine/miner';
import { formatOpeningLeakLine, useNotationStyle } from '../engine/notation';
import {
  detectOpeningLeaks,
  summarizeClockDiscipline,
  type OpeningLeakNode,
} from '../engine/openingLeaks';
import type { RapidForensicsSummary } from '../engine/rapidForensics';
import { sfx } from '../engine/soundHaptics';
import type {
  Color,
  FailureMode,
  GameRecord,
  MiningMode,
  MomentRecord,
  SkillProfileRecord,
  StructureDepthRecord,
  TimeControlFilter,
} from '../types';

export type NavTab = 'deck' | 'autopsy' | 'fsrs' | 'gym' | 'forge';

interface CommandDeckProps {
  profile: SkillProfileRecord;
  games: GameRecord[];
  moments: MomentRecord[];
  forensics: RapidForensicsSummary;
  noveltiesCount: number;
  pendingMomentsCount: number;
  dueFsrsCount: number;
  structures: StructureDepthRecord[];
  onRefreshData: () => Promise<void>;
  onNavigate: (tab: NavTab) => void;
  onOpenLeakInLab: (leak: OpeningLeakNode) => void;
  onOpenGameInReview: (gameId: string) => void;
  onOpenConvert?: () => void;
}

const DNA_LABELS: Array<{ key: keyof SkillProfileRecord['dna']; label: string }> = [
  { key: 'blunderRadar', label: 'Spot Blunders' },
  { key: 'plyDepth', label: 'Look Ahead' },
  { key: 'quietAttack', label: 'Attacking' },
  { key: 'baitResistance', label: 'Spot Traps' },
  { key: 'steelmanSurvival', label: 'Tough Defense' },
  { key: 'isomorphicTransfer', label: 'New Boards' },
  { key: 'prophylaxis', label: 'Stop Threats' },
];

const FAILURE_PLAIN: Record<FailureMode, string> = {
  'Tunnel Vision': 'Missed Threat',
  'Horizon Cut-off': 'Stopped Early',
  'Hope Chess': 'Bad Guess',
  'Missed Gift': 'Missed Win',
  'Initiative Drop': 'Too Slow',
  'Phantom Fear': 'Fake Fear',
};

type SyncSource = 'lichess' | 'chesscom' | 'pgn';
type SyncPreset = 'new_only' | '1' | '5' | '10' | '20';

function presetToSyncOptions(preset: SyncPreset, timeControlFilter: TimeControlFilter): SyncOptions {
  if (preset === 'new_only') return { limit: 20, onlyNew: true, timeControlFilter };
  return { limit: parseInt(preset, 10), onlyNew: false, timeControlFilter };
}

export const CommandDeck: React.FC<CommandDeckProps> = ({
  profile,
  games,
  moments,
  forensics,
  noveltiesCount,
  pendingMomentsCount,
  dueFsrsCount,
  structures,
  onRefreshData,
  onNavigate,
  onOpenLeakInLab,
  onOpenGameInReview,
  onOpenConvert,
}) => {
  const notationStyle = useNotationStyle();
  const [source, setSource] = useState<SyncSource>('lichess');
  const [lichessUser, setLichessUser] = useState(
    () => localStorage.getItem('crucible_lichess_user') ?? ''
  );
  const [chessComUser, setChessComUser] = useState(
    () => localStorage.getItem('crucible_chesscom_user') ?? ''
  );
  const [syncPreset, setSyncPreset] = useState<SyncPreset>('5');
  const [tcFilter, setTcFilter] = useState<TimeControlFilter>('all');
  const [pgnText, setPgnText] = useState('');
  const [pgnColor, setPgnColor] = useState<Color>('w');
  const miningMode: MiningMode = profile.calibration.miningMode ?? 'fast';

  const setMiningMode = async (next: MiningMode) => {
    if (next === miningMode || mining) return;
    sfx.play('toggle');
    await updateCalibration({ miningMode: next });
    await onRefreshData();
  };

  const [mining, setMining] = useState<MineProgress | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [syncReport, setSyncReport] = useState<{
    message: string;
    extractedCount: number;
  } | null>(null);
  const [backupNotice, setBackupNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null
  );
  const [showAllGames, setShowAllGames] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const handleExportBackup = async () => {
    setBackupNotice(null);
    try {
      const counts = await exportBackupToFile();
      sfx.play('solve');
      setBackupNotice({
        type: 'ok',
        text: `Saved (${counts.games} games, ${counts.fsrsCards} cards)`,
      });
    } catch (err) {
      sfx.play('wrong');
      setBackupNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Backup failed',
      });
    }
  };

  const handleRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBackupNotice(null);
    try {
      const summary = await restoreBackupFromFile(file);
      await onRefreshData();
      sfx.play('solve');
      setBackupNotice({
        type: 'ok',
        text: `Restored ${summary.games} games, ${summary.fsrsCards} cards`,
      });
    } catch (err) {
      sfx.play('wrong');
      setBackupNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Restore failed',
      });
    }
  };

  const hasAttempts = profile.totalAttempted > 0;
  const weakestDna = DNA_LABELS.reduce((min, item) =>
    profile.dna[item.key] < profile.dna[min.key] ? item : min
  );

  const avgDna = Math.round(
    Object.values(profile.dna).reduce((sum, v) => sum + v, 0) /
      Object.values(profile.dna).length
  );

  const momentStatsByGame = useMemo(() => {
    const map = new Map<string, { total: number; pending: number }>();
    for (const m of moments) {
      const cur = map.get(m.gameId) ?? { total: 0, pending: 0 };
      cur.total += 1;
      if (!m.solved) cur.pending += 1;
      map.set(m.gameId, cur);
    }
    return map;
  }, [moments]);

  const unanalyzedGames = useMemo(() => games.filter((g) => !g.analyzed), [games]);

  const failureEntries = (
    Object.entries(profile.failureHistogram) as Array<[FailureMode, number]>
  ).filter(([, count]) => count > 0);

  const clockStats = useMemo(() => summarizeClockDiscipline(moments), [moments]);
  const openingLeaks = useMemo(
    () => detectOpeningLeaks(games, moments, { limit: 4 }),
    [games, moments]
  );

  const aggregatedStructures = useMemo(() => {
    const byLabel = new Map<string, StructureDepthRecord>();
    for (const s of structures) {
      const prev = byLabel.get(s.label);
      if (!prev) {
        byLabel.set(s.label, { ...s });
      } else {
        byLabel.set(s.label, {
          ...prev,
          visits: prev.visits + s.visits,
          depthLayer: Math.min(4, Math.max(prev.depthLayer, s.depthLayer)) as 1 | 2 | 3 | 4,
        });
      }
    }
    return Array.from(byLabel.values())
      .sort((a, b) => b.visits - a.visits)
      .slice(0, 5);
  }, [structures]);

  const runMiningPipeline = async (loader: (signal: AbortSignal) => Promise<SyncResult>) => {
    setErrorMsg(null);
    setSyncReport(null);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      setMining({
        gameIndex: 0,
        totalGames: 1,
        ply: 0,
        totalPlies: 1,
        status: 'Syncing...',
      });
      const res = await loader(controller.signal);
      if (controller.signal.aborted) {
        setSyncReport({ message: 'Scan cancelled', extractedCount: 0 });
        await onRefreshData();
        return;
      }
      if (res.toMine.length === 0) {
        setSyncReport({
          message: `Up to date · ${res.skippedExisting} cached`,
          extractedCount: 0,
        });
        await onRefreshData();
        return;
      }

      const extracted = await mineGamesDeepAutopsy(
        res.toMine,
        (p) => setMining(p),
        miningMode,
        controller.signal
      );
      setSyncReport({
        message: `${extracted.length} moment${extracted.length === 1 ? '' : 's'} from ${res.toMine.length} game${res.toMine.length === 1 ? '' : 's'}`,
        extractedCount: extracted.length,
      });
      await onRefreshData();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setSyncReport({ message: 'Scan cancelled', extractedCount: 0 });
        await onRefreshData();
      } else {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      abortRef.current = null;
      setMining(null);
    }
  };

  const cancelMining = () => {
    sfx.play('toggle');
    abortRef.current?.abort();
  };

  const remineGames = async (targetGames: GameRecord[]) => {
    if (targetGames.length === 0 || mining) return;
    await runMiningPipeline(async () => ({
      fetched: targetGames.length,
      toMine: targetGames,
      skippedExisting: 0,
      skippedAborts: 0,
    }));
  };

  const handlePrimarySync = () => {
    const opts = presetToSyncOptions(syncPreset, tcFilter);
    if (source === 'lichess') {
      runMiningPipeline((signal) => importFromLichess(lichessUser, { ...opts, signal }));
    } else if (source === 'chesscom') {
      runMiningPipeline((signal) => importFromChessCom(chessComUser, { ...opts, signal }));
    } else {
      runMiningPipeline(() => importFromPgnText(pgnText, pgnColor));
    }
  };

  const miningPct = mining
    ? mining.gameIndex === 0
      ? 5
      : Math.min(
          100,
          Math.round(
            (((mining.gameIndex - 1 + mining.ply / Math.max(1, mining.totalPlies)) /
              Math.max(1, mining.totalGames)) *
              100)
          )
        )
    : 0;

  const activeInputValue = source === 'lichess' ? lichessUser : chessComUser;
  const canSync =
    !mining &&
    (source === 'pgn' ? pgnText.trim().length > 0 : activeInputValue.trim().length > 0);

  return (
    <div className="space-y-6">
      {/* Salon Masthead */}
      <div className="flex items-end justify-between border-b border-[#c8a15a]/15 pb-3.5">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="font-serif text-3xl font-semibold tracking-tight text-[#f4ead8]">
            Home
          </h1>
          <span className="border-l border-[#c8a15a]/25 pl-3 text-xs tracking-wide text-[#c8a15a]">
            {hasAttempts ? `Weakest: ${weakestDna.label}` : 'Baseline · Ready to train'}
          </span>
        </div>

        <div className="flex items-baseline gap-3">
          <span className="font-mono text-xs text-[#8a7a67]">
            {profile.totalSolved}/{profile.totalAttempted} solved
            {profile.sessionsCompleted > 0 ? ` · ${profile.sessionsCompleted} sessions` : ''}
          </span>
          <span className="font-serif text-2xl font-semibold text-[#dfbe7a]">{avgDna}</span>
        </div>
      </div>

      {/* First-run Onboarding Banner */}
      {games.length === 0 && !mining && (
        <section className="salon-card rounded-sm border-[#c8a15a]/35 p-4">
          <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
            <div className="space-y-1">
              <div className="font-serif text-lg font-semibold text-[#f4ead8]">
                Start fixing your chess leaks
              </div>
              <p className="text-xs leading-relaxed text-[#b7a690]">
                1. Sync Lichess, Chess.com, or PGN below (or load 3 sample games). 2. Solve your
                blunders blind in <strong className="text-[#eae0ce]">Review</strong>. 3. Drill the
                same tactics on fresh boards in <strong className="text-[#eae0ce]">Repeat</strong>.
              </p>
            </div>
            <button
              type="button"
              onClick={() => runMiningPipeline(importSampleGames)}
              className="flex shrink-0 items-center justify-center gap-1.5 rounded-sm bg-[#c8a15a] px-4 py-2 text-xs font-semibold text-[#140f0b] transition hover:bg-[#d9b672] cursor-pointer"
            >
              <Flame className="h-3.5 w-3.5" />
              Try 3 Sample Games
            </button>
          </div>
        </section>
      )}

      {/* Unified Sync Ledger */}
      <section className="salon-card rounded-sm p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex rounded-sm border border-[#c8a15a]/18 bg-[#120e0b]/70 p-0.5">
            {(
              [
                { id: 'lichess', label: 'Lichess' },
                { id: 'chesscom', label: 'Chess.com' },
                { id: 'pgn', label: 'PGN' },
              ] as const
            ).map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setSource(s.id)}
                className={`rounded-xs px-3 py-1 text-xs font-medium transition cursor-pointer ${
                  source === s.id
                    ? 'bg-[#2a2018] text-[#f4ead8]'
                    : 'text-[#8c7b67] hover:text-[#dfd2bc]'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div
              title="Fast is best for phones. Deep takes longer on desktop to find deeper 3-4 move tactics."
              className="inline-flex rounded-sm border border-[#c8a15a]/18 bg-[#120e0b]/70 p-0.5"
            >
              {(
                [
                  { id: 'fast', label: 'Fast' },
                  { id: 'deep', label: 'Deep' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  disabled={Boolean(mining)}
                  onClick={() => setMiningMode(m.id)}
                  className={`rounded-xs px-2.5 py-1 text-[11px] font-medium transition cursor-pointer disabled:opacity-40 ${
                    miningMode === m.id
                      ? m.id === 'deep'
                        ? 'bg-[#c8a15a]/25 text-[#f4ead8]'
                        : 'bg-[#2a2018] text-[#f4ead8]'
                      : 'text-[#8c7b67] hover:text-[#dfd2bc]'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            {source !== 'pgn' && (
              <>
                <select
                  aria-label="Time control filter"
                  value={tcFilter}
                  onChange={(e) => setTcFilter(e.target.value as TimeControlFilter)}
                  className="rounded-sm border border-[#c8a15a]/20 bg-[#120e0b] px-2 py-1 font-mono text-[11px] text-[#d4c4ac] focus:border-[#c8a15a] focus:outline-none cursor-pointer"
                >
                  <option value="all">All speeds</option>
                  <option value="rapid_plus">Rapid+</option>
                  <option value="blitz_plus">Blitz+</option>
                </select>
                <select
                  aria-label="Sync game count"
                  value={syncPreset}
                  onChange={(e) => setSyncPreset(e.target.value as SyncPreset)}
                  className="rounded-sm border border-[#c8a15a]/20 bg-[#120e0b] px-2.5 py-1 font-mono text-xs text-[#dfbe7a] focus:border-[#c8a15a] focus:outline-none cursor-pointer"
                >
                  <option value="new_only">New</option>
                  <option value="1">1</option>
                  <option value="5">5</option>
                  <option value="10">10</option>
                  <option value="20">20</option>
                </select>
              </>
            )}

            <button
              type="button"
              disabled={Boolean(mining)}
              onClick={() => runMiningPipeline(importSampleGames)}
              className="flex items-center gap-1.5 rounded-sm border border-[#a6342f]/40 bg-[#a6342f]/15 px-3 py-1 text-xs font-medium text-[#e58982] transition hover:bg-[#a6342f]/25 disabled:opacity-40 cursor-pointer"
            >
              <Flame className="h-3.5 w-3.5" />
              Sample
            </button>
          </div>
        </div>

        {source !== 'pgn' ? (
          <div className="mt-3 flex gap-2">
            <input
              type="text"
              value={activeInputValue}
              onChange={(e) => {
                const val = e.target.value;
                if (source === 'lichess') {
                  setLichessUser(val);
                  localStorage.setItem('crucible_lichess_user', val);
                } else {
                  setChessComUser(val);
                  localStorage.setItem('crucible_chesscom_user', val);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canSync) handlePrimarySync();
              }}
              placeholder={source === 'lichess' ? 'Lichess handle' : 'Chess.com handle'}
              className="salon-inset w-full rounded-sm px-3.5 py-2 text-sm text-[#f4ead8] placeholder-[#6e6050] focus:border-[#c8a15a]/50 focus:outline-none"
            />
            <button
              type="button"
              disabled={!canSync}
              onClick={handlePrimarySync}
              className="flex shrink-0 items-center gap-2 rounded-sm bg-[#c8a15a] px-4 py-2 text-xs font-semibold tracking-wide text-[#140f0b] transition hover:bg-[#d9b672] disabled:opacity-35 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${mining ? 'animate-spin' : ''}`} />
              Sync
            </button>
          </div>
        ) : (
          <div className="mt-3 space-y-2.5">
            <textarea
              rows={3}
              value={pgnText}
              onChange={(e) => setPgnText(e.target.value)}
              placeholder="Paste PGN..."
              className="salon-inset w-full rounded-sm p-3 font-mono text-xs text-[#eae0ce] placeholder-[#6e6050] focus:border-[#c8a15a]/50 focus:outline-none"
            />
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => setPgnColor((c) => (c === 'w' ? 'b' : 'w'))}
                className="flex items-center gap-2 rounded-sm border border-[#c8a15a]/25 bg-[#120e0b] px-3 py-1 text-xs text-[#dfd2bc] cursor-pointer"
              >
                <span
                  className={`h-2.5 w-2.5 rounded-full ring-1 ring-[#c8a15a]/40 ${
                    pgnColor === 'w' ? 'bg-[#f4ead8]' : 'bg-[#2a2018]'
                  }`}
                />
                Playing as {pgnColor === 'w' ? 'White' : 'Black'}
              </button>
              <button
                type="button"
                disabled={!canSync}
                onClick={handlePrimarySync}
                className="rounded-sm bg-[#c8a15a] px-4 py-1.5 text-xs font-semibold text-[#140f0b] transition hover:bg-[#d9b672] disabled:opacity-35 cursor-pointer"
              >
                Scan PGN
              </button>
            </div>
          </div>
        )}

        {mining && (
          <div className="mt-3 space-y-1.5">
            <div className="flex items-center justify-between gap-2 font-mono text-[11px] text-[#dfbe7a]">
              <span className="truncate">{mining.status}</span>
              <div className="flex shrink-0 items-center gap-2">
                <span>{miningPct}%</span>
                <button
                  type="button"
                  onClick={cancelMining}
                  className="flex items-center gap-1 rounded-xs border border-[#a6342f]/40 bg-[#a6342f]/15 px-2 py-0.5 font-sans text-[10px] font-medium text-[#e58982] hover:bg-[#a6342f]/30 cursor-pointer"
                >
                  <X className="h-3 w-3" />
                  Cancel
                </button>
              </div>
            </div>
            <div className="h-[2px] w-full overflow-hidden bg-[#2b2119]">
              <div
                className="h-full bg-[#c8a15a] transition-all duration-150"
                style={{ width: `${miningPct}%` }}
              />
            </div>
          </div>
        )}

        {errorMsg && <div className="mt-2.5 text-xs text-[#e58982]">{errorMsg}</div>}

        {syncReport && !mining && (
          <div className="mt-3 flex items-center justify-between border-t border-[#c8a15a]/12 pt-2.5 text-xs text-[#d4c4ac]">
            <span>{syncReport.message}</span>
            {syncReport.extractedCount > 0 && (
              <button
                type="button"
                onClick={() => onNavigate('autopsy')}
                className="flex items-center gap-1 font-medium text-[#dfbe7a] hover:text-[#f4ead8] cursor-pointer"
              >
                Open Review <ArrowRight className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </section>

      {/* 4 Architectural Salon Tiles */}
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => onNavigate('autopsy')}
          className="salon-card group flex flex-col justify-between rounded-sm p-4 text-left transition hover:border-[#c8a15a]/40 cursor-pointer"
        >
          <div className="flex items-center justify-between text-[#9e8f7b]">
            <span className="text-xs tracking-wide">Review</span>
            <Crosshair className="h-4 w-4 text-[#d15b54]" />
          </div>
          <div className="mt-3 font-serif text-4xl font-semibold text-[#f4ead8]">
            {pendingMomentsCount}
          </div>
          <div className="mt-1 text-[11px] text-[#8a7a67]">
            {pendingMomentsCount > 0 ? 'blunders waiting' : 'queue clear'}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('fsrs')}
          className="salon-card group flex flex-col justify-between rounded-sm p-4 text-left transition hover:border-[#c8a15a]/40 cursor-pointer"
        >
          <div className="flex items-center justify-between text-[#9e8f7b]">
            <span className="text-xs tracking-wide">Repeat</span>
            <Layers className="h-4 w-4 text-[#69a37e]" />
          </div>
          <div className="mt-3 font-serif text-4xl font-semibold text-[#f4ead8]">
            {dueFsrsCount}
          </div>
          <div className="mt-1 text-[11px] text-[#8a7a67]">
            {dueFsrsCount > 0 ? 'due now' : 'all caught up'}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('gym')}
          className="salon-card group flex flex-col justify-between rounded-sm p-4 text-left transition hover:border-[#c8a15a]/40 cursor-pointer"
        >
          <div className="flex items-center justify-between text-[#9e8f7b]">
            <span className="text-xs tracking-wide">Gym</span>
            <Brain className="h-4 w-4 text-[#c8a15a]" />
          </div>
          <div className="mt-3 font-serif text-4xl font-semibold text-[#f4ead8]">
            {profile.calibration.vizPlyDepth}
          </div>
          <div className="mt-1 text-[11px] text-[#8a7a67]">steps · Look Ahead</div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('forge')}
          className="salon-card group flex flex-col justify-between rounded-sm p-4 text-left transition hover:border-[#c8a15a]/40 cursor-pointer"
        >
          <div className="flex items-center justify-between text-[#9e8f7b]">
            <span className="text-xs tracking-wide">Lab</span>
            <Sparkles className="h-4 w-4 text-[#dfbe7a]" />
          </div>
          <div className="mt-3 font-serif text-4xl font-semibold text-[#f4ead8]">
            {noveltiesCount}
          </div>
          <div className="mt-1 text-[11px] text-[#8a7a67]">saved openings</div>
        </button>
      </section>

      {/* Scorebook Telemetry + Games Ledger */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="salon-card rounded-sm p-5">
          <div className="mb-4 flex items-center justify-between border-b border-[#c8a15a]/12 pb-2">
            <span className="font-serif text-lg font-medium text-[#f4ead8]">Skills</span>
            <span className="font-mono text-xs text-[#9e8f7b]">{avgDna}</span>
          </div>
          <div className="space-y-3">
            {DNA_LABELS.map((item) => {
              const score = profile.dna[item.key];
              const pct = Math.min(100, Math.max(8, ((score - 400) / 1800) * 100));
              const isWeakest = hasAttempts && item.key === weakestDna.key;
              return (
                <div key={item.key} className="flex items-center gap-3">
                  <span className="flex w-24 items-center gap-1.5 text-xs text-[#9e8f7b]">
                    {isWeakest && <span className="h-1.5 w-1.5 rounded-full bg-[#c8a15a]" />}
                    <span className={isWeakest ? 'text-[#dfbe7a] font-medium' : ''}>
                      {item.label}
                    </span>
                  </span>
                  <div className="h-[3px] flex-1 overflow-hidden bg-[#2b2119]">
                    <div
                      className={`h-full transition-all ${
                        isWeakest ? 'bg-[#c8a15a]' : 'bg-[#5c9470]'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <span className="w-10 text-right font-mono text-xs text-[#b7a690]">
                    {score}
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        <section className="salon-card flex flex-col justify-between space-y-4 rounded-sm p-5">
          <div className="space-y-4">
            {failureEntries.length > 0 && (
              <div>
                <div className="mb-2 text-xs text-[#9e8f7b]">Common Mistakes</div>
                <div className="flex flex-wrap gap-1.5">
                  {failureEntries.map(([mode, count]) => (
                    <span
                      key={mode}
                      className="rounded-sm border border-[#a6342f]/35 bg-[#a6342f]/15 px-2.5 py-0.5 text-xs text-[#e58982]"
                    >
                      {FAILURE_PLAIN[mode] ?? mode}{' '}
                      <span className="ml-1 font-mono font-semibold">{count}</span>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {(forensics.decidedGames > 0 || forensics.worstPhase) && (
              <div>
                <div className="mb-2 flex items-center justify-between text-xs text-[#9e8f7b]">
                  <span>Rapid Forensics</span>
                  {forensics.estimatedUserElo && (
                    <span className="font-mono text-[11px] text-[#dfbe7a]">
                      ~{forensics.estimatedUserElo} Elo
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div className="salon-inset rounded-sm px-2.5 py-2">
                    <div className="text-[10px] text-[#8a7a67]">Flag Rate</div>
                    <div
                      className={`mt-0.5 font-mono text-sm font-semibold ${
                        forensics.flagRatePct >= 15 ? 'text-[#e58982]' : 'text-[#f4ead8]'
                      }`}
                    >
                      {forensics.flagRatePct}%
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (onOpenConvert) {
                        sfx.play('toggle');
                        onOpenConvert();
                      }
                    }}
                    title="Open Live-Clock Conversion Arena"
                    className="salon-inset rounded-sm px-2.5 py-2 text-left transition hover:border-[#c8a15a]/40 cursor-pointer"
                  >
                    <div className="text-[10px] text-[#8a7a67]">Convert</div>
                    <div
                      className={`mt-0.5 font-mono text-sm font-semibold ${
                        forensics.conversionRatePct !== null && forensics.conversionRatePct < 70
                          ? 'text-[#e58982]'
                          : 'text-[#88c29d]'
                      }`}
                    >
                      {forensics.conversionRatePct !== null ? `${forensics.conversionRatePct}%` : '—'}
                    </div>
                  </button>
                  <div className="salon-inset rounded-sm px-2.5 py-2">
                    <div className="text-[10px] text-[#8a7a67]">M15 Clock</div>
                    <div
                      className={`mt-0.5 font-mono text-sm font-semibold ${
                        forensics.avgMove15ClockPct !== null && forensics.avgMove15ClockPct < 65
                          ? 'text-[#dfbe7a]'
                          : 'text-[#f4ead8]'
                      }`}
                    >
                      {forensics.avgMove15ClockPct !== null ? `${forensics.avgMove15ClockPct}%` : '—'}
                    </div>
                  </div>
                  <div className="salon-inset rounded-sm px-2.5 py-2">
                    <div className="text-[10px] text-[#8a7a67]">Phase Leak</div>
                    <div className="mt-0.5 font-mono text-xs font-semibold capitalize text-[#e58982]">
                      {forensics.worstPhase ?? '—'}
                    </div>
                  </div>
                </div>
                {(forensics.tiltRematchLosses > 0 || forensics.cascadeBlunders > 0) && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {forensics.tiltRematchLosses > 0 && (
                      <span className="rounded-sm border border-[#a6342f]/40 bg-[#a6342f]/15 px-2 py-0.5 text-[11px] text-[#e58982]">
                        Tilt streaks <span className="ml-1 font-mono font-semibold">{forensics.tiltRematchLosses}</span>
                      </span>
                    )}
                    {forensics.cascadeBlunders > 0 && (
                      <span className="rounded-sm border border-[#c8a15a]/35 bg-[#c8a15a]/12 px-2 py-0.5 text-[11px] text-[#dfbe7a]">
                        Cascade blunders <span className="ml-1 font-mono font-semibold">{forensics.cascadeBlunders}</span>
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {clockStats.taggedTotal > 0 && (
              <div>
                <div className="mb-2 flex items-center justify-between text-xs text-[#9e8f7b]">
                  <span>Clock Discipline</span>
                  {clockStats.recommendThinkLock && (profile.calibration.thinkLockSeconds ?? 0) === 0 && (
                    <button
                      type="button"
                      onClick={async () => {
                        sfx.play('toggle');
                        await updateCalibration({ thinkLockSeconds: 5 });
                        await onRefreshData();
                      }}
                      className="rounded-sm border border-[#c8a15a]/40 bg-[#c8a15a]/15 px-2 py-0.5 text-[11px] font-medium text-[#dfbe7a] transition hover:bg-[#c8a15a]/25 cursor-pointer"
                    >
                      Enable 5s Think Lock
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <span className="rounded-sm border border-[#c8a15a]/30 bg-[#c8a15a]/12 px-2.5 py-0.5 text-xs text-[#dfbe7a]">
                    Impulse <span className="ml-1 font-mono font-semibold">{clockStats.impulseCount}</span>
                  </span>
                  <span className="rounded-sm border border-[#a6342f]/35 bg-[#a6342f]/15 px-2.5 py-0.5 text-xs text-[#e58982]">
                    Time Trouble <span className="ml-1 font-mono font-semibold">{clockStats.timeTroubleCount}</span>
                  </span>
                </div>
              </div>
            )}

            {openingLeaks.length > 0 && (
              <div>
                <div className="mb-2 flex items-center justify-between text-xs text-[#9e8f7b]">
                  <span>Opening Leaks</span>
                  <span className="text-[11px] text-[#756756]">Recurring traps &amp; low-score lines</span>
                </div>
                <div className="space-y-1">
                  {openingLeaks.map((leak) => {
                    const formattedLeak = formatOpeningLeakLine(leak, notationStyle);
                    return (
                      <div
                        key={leak.id}
                        className="flex items-center justify-between gap-2 rounded-xs border border-[#c8a15a]/12 bg-[#140f0b]/60 px-2.5 py-1.5 text-xs"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ring-1 ring-[#c8a15a]/40 ${
                              leak.userColor === 'w' ? 'bg-[#f4ead8]' : 'bg-[#2a2018]'
                            }`}
                          />
                          <span className="flex min-w-0 items-center gap-1 font-mono text-[11px] text-[#d4c4ac]">
                            <span className="truncate">{formattedLeak.prefixText}</span>
                            <span className="shrink-0 text-[#e58982]">
                              {formattedLeak.playedMoveText}
                            </span>
                          </span>
                        </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="font-mono text-[11px] text-[#8a7a67]">
                          {leak.visits}x · {leak.scorePct}%
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            sfx.play('toggle');
                            onOpenLeakInLab(leak);
                          }}
                          className="rounded-xs border border-[#c8a15a]/30 bg-[#1b1511] px-2 py-0.5 text-[11px] font-medium text-[#dfbe7a] hover:border-[#c8a15a] cursor-pointer"
                        >
                          Inspect
                        </button>
                      </div>
                    </div>
                    );
                  })}
                </div>
              </div>
            )}

            {aggregatedStructures.length > 0 && (
              <div>
                <div className="mb-2 text-xs text-[#9e8f7b]">Pawn Structures</div>
                <div className="flex flex-wrap gap-1.5">
                  {aggregatedStructures.map((s) => (
                    <span
                      key={s.label}
                      className="rounded-sm border border-[#c8a15a]/20 bg-[#140f0b]/60 px-2.5 py-0.5 text-xs text-[#d4c4ac]"
                    >
                      <span className="mr-1 font-mono font-semibold text-[#dfbe7a]">
                        {s.visits}x
                      </span>
                      {s.label}
                    </span>
                  ))}
                </div>
              </div>
            )}

            <div>
              <div className="mb-2 flex items-center justify-between border-b border-[#c8a15a]/12 pb-2">
                <span className="font-serif text-lg font-medium text-[#f4ead8]">
                  Games ({games.length})
                </span>
                <div className="flex items-center gap-2">
                  {unanalyzedGames.length > 0 && (
                    <button
                      type="button"
                      disabled={Boolean(mining)}
                      onClick={() => remineGames(unanalyzedGames)}
                      className="rounded-xs border border-[#c8a15a]/35 bg-[#c8a15a]/15 px-2 py-0.5 text-[11px] font-medium text-[#dfbe7a] hover:bg-[#c8a15a]/25 disabled:opacity-40 cursor-pointer"
                    >
                      Scan {unanalyzedGames.length} unanalyzed
                    </button>
                  )}
                  {games.length > 12 && (
                    <button
                      type="button"
                      onClick={() => setShowAllGames((s) => !s)}
                      className="text-[11px] text-[#8a7a67] hover:text-[#dfbe7a] cursor-pointer"
                    >
                      {showAllGames ? 'Show less' : `Show all (${games.length})`}
                    </button>
                  )}
                </div>
              </div>
              {games.length === 0 ? (
                <div className="py-6 text-center font-serif text-sm italic text-[#756756]">
                  No games recorded yet
                </div>
              ) : (
                <div className="max-h-56 space-y-1 overflow-y-auto">
                  {(showAllGames ? games : games.slice(0, 12)).map((g) => {
                    const stats = momentStatsByGame.get(g.id);
                    return (
                      <div
                        key={g.id}
                        className="flex items-center justify-between gap-2 rounded-xs px-2 py-1.5 text-xs text-[#d4c4ac] transition hover:bg-[#241c16]"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                g.analyzed ? 'bg-[#69a37e]' : 'bg-[#c8a15a]'
                              }`}
                            />
                            <span className="truncate">
                              {g.white} — {g.black}
                            </span>
                          </div>
                          {g.openingName && (
                            <div className="truncate pl-3.5 text-[10px] text-[#756756]">
                              {g.openingName}
                            </div>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
                          {stats && stats.total > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                sfx.play('toggle');
                                onOpenGameInReview(g.id);
                              }}
                              title="Open moments from this game in Review"
                              className={`rounded-xs border px-1.5 py-0.5 font-sans text-[10px] cursor-pointer ${
                                stats.pending > 0
                                  ? 'border-[#a6342f]/40 bg-[#a6342f]/15 text-[#e58982] hover:bg-[#a6342f]/25'
                                  : 'border-[#4c8662]/35 bg-[#4c8662]/10 text-[#88c29d] hover:bg-[#4c8662]/20'
                              }`}
                            >
                              {stats.pending > 0 ? `${stats.pending} left` : 'Done'}
                            </button>
                          )}
                          <span className="text-[#8a7a67]">{g.result}</span>
                          <button
                            type="button"
                            disabled={Boolean(mining)}
                            onClick={() => remineGames([g])}
                            title="Re-scan this game"
                            aria-label={`Re-scan ${g.white} vs ${g.black}`}
                            className="flex items-center gap-1 rounded-xs border border-[#c8a15a]/18 bg-[#140f0b]/70 px-1.5 py-0.5 font-sans text-[10px] text-[#b7a690] transition hover:border-[#c8a15a]/45 hover:text-[#dfbe7a] disabled:opacity-35 cursor-pointer"
                          >
                            <RotateCcw className="h-2.5 w-2.5" />
                            Scan
                          </button>
                          <button
                            type="button"
                            disabled={Boolean(mining)}
                            onClick={async () => {
                              sfx.play('toggle');
                              await deleteGameAndMoments(g.id);
                              await onRefreshData();
                            }}
                            title="Delete game and its review moments"
                            aria-label={`Delete ${g.white} vs ${g.black}`}
                            className="rounded-xs p-1 text-[#756756] transition hover:text-[#e58982] disabled:opacity-35 cursor-pointer"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#c8a15a]/12 pt-3">
            <span
              className={`text-[11px] ${
                backupNotice
                  ? backupNotice.type === 'ok'
                    ? 'text-[#88c29d]'
                    : 'text-[#e58982]'
                  : 'text-[#756756]'
              }`}
            >
              {backupNotice ? backupNotice.text : 'Local data only'}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleExportBackup}
                className="flex items-center gap-1 rounded-sm border border-[#c8a15a]/20 bg-[#140f0b]/70 px-2.5 py-1 text-[11px] font-medium text-[#d4c4ac] transition hover:border-[#c8a15a]/50 hover:text-[#f4ead8] cursor-pointer"
              >
                <Download className="h-3 w-3 text-[#c8a15a]" />
                Backup
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-1 rounded-sm border border-[#c8a15a]/20 bg-[#140f0b]/70 px-2.5 py-1 text-[11px] font-medium text-[#d4c4ac] transition hover:border-[#c8a15a]/50 hover:text-[#f4ead8] cursor-pointer"
              >
                <Upload className="h-3 w-3 text-[#c8a15a]" />
                Restore
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                onChange={handleRestoreFile}
                className="hidden"
              />
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
