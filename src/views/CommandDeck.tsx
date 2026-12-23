import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  Flame,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { deleteGameAndMoments, updateCalibration } from '../db/database';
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
import { summarizeOpeningBaseline } from '../engine/openingAccuracy';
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

export type NavTab = 'deck' | 'autopsy' | 'fsrs' | 'gym' | 'openings' | 'forge';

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

const DNA_LABELS: Array<{ key: keyof SkillProfileRecord['dna']; label: string; tip: string }> = [
  { key: 'blunderRadar', label: 'Blunders', tip: 'Spotting hanging pieces and blunders' },
  { key: 'plyDepth', label: 'Depth', tip: 'Visualizing multi-move sequences' },
  { key: 'quietAttack', label: 'Attack', tip: 'Finding quiet attacking setups' },
  { key: 'baitResistance', label: 'Traps', tip: 'Resisting tempting blunders and traps' },
  { key: 'steelmanSurvival', label: 'Defense', tip: 'Finding tough defensive moves' },
  { key: 'isomorphicTransfer', label: 'Transfer', tip: 'Spotting known patterns on fresh boards' },
  { key: 'prophylaxis', label: 'Threats', tip: 'Preventing opponent threats' },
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

function shortStructure(label: string): string {
  const cleaned = label
    .replace(/Classical Double-King Center/i, 'Open e4/e5')
    .replace(/Dynamic Pawn Skeleton/i, 'Dynamic')
    .replace(/Queen-Side Center Clash/i, 'Queenside')
    .replace(/French\/Locked Pawn Chain/i, 'French Chain')
    .replace(/Open\/Asymmetric e4-c5 Tension/i, 'Sicilian e4/c5');
  return cleaned;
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

  const toggleMiningMode = async () => {
    if (mining) return;
    sfx.play('toggle');
    await updateCalibration({ miningMode: miningMode === 'fast' ? 'deep' : 'fast' });
    await onRefreshData();
  };

  const [mining, setMining] = useState<MineProgress | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [syncReport, setSyncReport] = useState<{
    message: string;
    extractedCount: number;
  } | null>(null);
  const [showAllGames, setShowAllGames] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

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
  const openingBaseline = useMemo(() => summarizeOpeningBaseline(games, 20), [games]);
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
        setSyncReport({ message: 'Cancelled', extractedCount: 0 });
        await onRefreshData();
        return;
      }
      if (res.toMine.length === 0) {
        setSyncReport({
          message: `Up to date (${res.skippedExisting} cached)`,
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
        setSyncReport({ message: 'Cancelled', extractedCount: 0 });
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
    <div className="space-y-4">
      {/* Minimal Header */}
      <div className="flex flex-wrap items-end justify-between gap-2 pb-1">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="text-[28px] font-semibold leading-none tracking-tight text-[#e8ece6]">
            Study
          </h1>
          <span className="font-mono text-xs text-[#d4b483]">
            {profile.totalSolved}/{profile.totalAttempted} solved
          </span>
        </div>

        <span className="font-mono text-[26px] font-semibold leading-none text-[#7fb069]">
          {avgDna}
        </span>
      </div>

      {/* Compact Empty-State Onboarding */}
      {games.length === 0 && !mining && (
        <section className="kyoto-surface flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
          <span className="text-sm font-medium text-[#c5d1c9]">
            Sync games below or try 3 sample games
          </span>
          <button
            type="button"
            onClick={() => runMiningPipeline(importSampleGames)}
            className="flex shrink-0 items-center gap-1.5 rounded-full bg-[#7fb069] px-4 py-2 text-xs font-semibold text-[#111614] transition hover:brightness-105 cursor-pointer"
          >
            <Flame className="h-3.5 w-3.5" />
            Sample (3)
          </button>
        </section>
      )}

      {/* Compact 1-Row Sync Bar */}
      <section className="kyoto-surface p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex shrink-0 rounded-full bg-[#111614] p-0.5">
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
                className={`rounded-full px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                  source === s.id
                    ? 'bg-[#7fb069] font-semibold text-[#111614]'
                    : 'text-[#a8b5ac] hover:text-[#e8ece6]'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>

          {source !== 'pgn' && (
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
              placeholder={source === 'lichess' ? '@lichess' : '@chesscom'}
              className="h-9 min-w-[120px] flex-1 rounded-full bg-[#111614] px-3.5 text-xs text-[#e8ece6] placeholder-[#68756d] focus:outline-none focus:ring-2 focus:ring-[#7fb069]/45"
            />
          )}

          {source !== 'pgn' && (
            <div className="flex shrink-0 items-center gap-1.5">
              <select
                aria-label="Time control filter"
                value={tcFilter}
                onChange={(e) => setTcFilter(e.target.value as TimeControlFilter)}
                className="h-9 rounded-full bg-[#212c26] px-2.5 text-xs font-medium text-[#c5d1c9] focus:outline-none cursor-pointer"
              >
                <option value="all" className="bg-[#18201c]">All</option>
                <option value="rapid_plus" className="bg-[#18201c]">Rapid+</option>
                <option value="blitz_plus" className="bg-[#18201c]">Blitz+</option>
              </select>
              <select
                aria-label="Sync game count"
                value={syncPreset}
                onChange={(e) => setSyncPreset(e.target.value as SyncPreset)}
                className="h-9 rounded-full bg-[#212c26] px-2.5 font-mono text-xs font-medium text-[#d4b483] focus:outline-none cursor-pointer"
              >
                <option value="new_only" className="bg-[#18201c]">New</option>
                <option value="1" className="bg-[#18201c]">1</option>
                <option value="5" className="bg-[#18201c]">5</option>
                <option value="10" className="bg-[#18201c]">10</option>
                <option value="20" className="bg-[#18201c]">20</option>
              </select>
            </div>
          )}

          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={Boolean(mining)}
              onClick={toggleMiningMode}
              title={miningMode === 'fast' ? 'Scan speed: Fast (click for Deep)' : 'Scan speed: Deep (click for Fast)'}
              className="flex h-9 items-center gap-1 rounded-full bg-[#212c26] px-3 text-xs font-medium text-[#c5d1c9] transition hover:bg-[#2a3730] hover:text-[#e8ece6] disabled:opacity-40 cursor-pointer"
            >
              <Zap className={`h-3.5 w-3.5 ${miningMode === 'deep' ? 'text-[#d4b483]' : 'text-[#7fb069]'}`} />
              <span>{miningMode === 'fast' ? 'Fast' : 'Deep'}</span>
            </button>

            <button
              type="button"
              disabled={Boolean(mining)}
              onClick={() => runMiningPipeline(importSampleGames)}
              title="Load 3 sample games"
              aria-label="Load 3 sample games"
              className="flex h-9 w-9 items-center justify-center rounded-full bg-[#212c26] text-[#d96b52] transition hover:bg-[#d96b52]/20 disabled:opacity-40 cursor-pointer"
            >
              <Flame className="h-4 w-4" />
            </button>

            {source !== 'pgn' && (
              <button
                type="button"
                disabled={!canSync}
                onClick={handlePrimarySync}
                className="flex h-9 items-center gap-1.5 rounded-full bg-[#7fb069] px-4 text-xs font-semibold text-[#111614] transition hover:brightness-105 disabled:opacity-35 cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${mining ? 'animate-spin' : ''}`} />
                Sync
              </button>
            )}
          </div>
        </div>

        {source === 'pgn' && (
          <div className="mt-2.5 space-y-2">
            <textarea
              rows={3}
              value={pgnText}
              onChange={(e) => setPgnText(e.target.value)}
              placeholder="Paste PGN..."
              className="kyoto-inset w-full p-3 font-mono text-xs text-[#e8ece6] placeholder-[#68756d] focus:outline-none focus:ring-2 focus:ring-[#7fb069]/45"
            />
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => setPgnColor((c) => (c === 'w' ? 'b' : 'w'))}
                className="flex items-center gap-2 rounded-full bg-[#212c26] px-3 py-1.5 text-xs font-medium text-[#e8ece6] cursor-pointer"
              >
                <span
                  className={`h-2.5 w-2.5 rounded-full ring-1 ring-white/25 ${
                    pgnColor === 'w' ? 'bg-[#e8ece6]' : 'bg-[#18201c]'
                  }`}
                />
                {pgnColor === 'w' ? 'White' : 'Black'}
              </button>
              <button
                type="button"
                disabled={!canSync}
                onClick={handlePrimarySync}
                className="rounded-full bg-[#7fb069] px-4 py-1.5 text-xs font-semibold text-[#111614] transition hover:brightness-105 disabled:opacity-35 cursor-pointer"
              >
                Scan
              </button>
            </div>
          </div>
        )}

        {mining && (
          <div className="mt-2.5 space-y-1.5 px-1">
            <div className="flex items-center justify-between gap-2 font-mono text-[11px] text-[#d4b483]">
              <span className="truncate">{mining.status}</span>
              <div className="flex shrink-0 items-center gap-2">
                <span>{miningPct}%</span>
                <button
                  type="button"
                  onClick={cancelMining}
                  className="flex items-center gap-1 rounded-full bg-[#d96b52]/20 px-2.5 py-0.5 font-sans text-[11px] font-medium text-[#f08c75] hover:bg-[#d96b52]/30 cursor-pointer"
                >
                  <X className="h-3 w-3" />
                  Stop
                </button>
              </div>
            </div>
            <div className="h-1 w-full overflow-hidden rounded-full bg-[#111614]">
              <div
                className="h-full rounded-full bg-[#7fb069] transition-all duration-150"
                style={{ width: `${miningPct}%` }}
              />
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="mt-2 rounded-xl bg-[#d96b52]/15 px-3 py-2 text-xs text-[#f08c75]">
            {errorMsg}
          </div>
        )}

        {syncReport && !mining && (
          <div className="mt-2.5 flex items-center justify-between border-t border-white/[0.06] px-1 pt-2 text-xs text-[#c5d1c9]">
            <span>{syncReport.message}</span>
            {syncReport.extractedCount > 0 && (
              <button
                type="button"
                onClick={() => onNavigate('autopsy')}
                className="flex items-center gap-1 font-semibold text-[#7fb069] hover:text-[#9ad082] cursor-pointer"
              >
                Review <ArrowRight className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </section>

      {/* 4 Sculptural Launch Tiles */}
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => onNavigate('autopsy')}
          className="kyoto-surface flex min-h-[96px] flex-col justify-between p-4 text-left transition hover:bg-[#1e2823] cursor-pointer"
        >
          <span className="text-[13px] font-medium text-[#a8b5ac]">Review</span>
          <span className="font-mono text-[34px] font-semibold leading-none text-[#d96b52]">
            {pendingMomentsCount}
          </span>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('fsrs')}
          className="kyoto-surface flex min-h-[96px] flex-col justify-between p-4 text-left transition hover:bg-[#1e2823] cursor-pointer"
        >
          <span className="text-[13px] font-medium text-[#a8b5ac]">Repeat</span>
          <span className="font-mono text-[34px] font-semibold leading-none text-[#7fb069]">
            {dueFsrsCount}
          </span>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('gym')}
          className="kyoto-surface flex min-h-[96px] flex-col justify-between p-4 text-left transition hover:bg-[#1e2823] cursor-pointer"
        >
          <span className="text-[13px] font-medium text-[#a8b5ac]">Gym</span>
          <span className="font-mono text-[34px] font-semibold leading-none text-[#d4b483]">
            5
          </span>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('forge')}
          className="kyoto-surface flex min-h-[96px] flex-col justify-between p-4 text-left transition hover:bg-[#1e2823] cursor-pointer"
        >
          <span className="text-[13px] font-medium text-[#a8b5ac]">Lab</span>
          <span className="font-mono text-[34px] font-semibold leading-none text-[#e8ece6]">
            {noveltiesCount}
          </span>
        </button>
      </section>

      {/* Skills & Forensics Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.08fr_1fr]">
        {/* Skills */}
        <section className="kyoto-surface p-5">
          <div className="mb-4 flex items-center justify-between">
            <span className="text-[15px] font-semibold text-[#e8ece6]">Skills</span>
            {hasAttempts && (
              <span className="text-xs font-medium text-[#d4b483]">
                Focus: {weakestDna.label}
              </span>
            )}
          </div>
          <div className="space-y-3">
            {DNA_LABELS.map((item) => {
              const score = profile.dna[item.key];
              const pct = Math.min(100, Math.max(10, ((score - 400) / 1800) * 100));
              const isWeakest = hasAttempts && item.key === weakestDna.key;
              return (
                <div key={item.key} title={item.tip} className="flex items-center gap-3">
                  <span
                    className={`flex w-[72px] shrink-0 items-center gap-1.5 text-xs ${
                      isWeakest ? 'font-semibold text-[#d96b52]' : 'font-medium text-[#a8b5ac]'
                    }`}
                  >
                    {isWeakest && <span className="h-1.5 w-1.5 rounded-full bg-[#d96b52]" />}
                    {item.label}
                  </span>
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-[#212c26]">
                    <div
                      className={`h-full rounded-full transition-all ${
                        isWeakest ? 'bg-[#d96b52]' : 'bg-[#7fb069]'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <span className="w-9 text-right font-mono text-xs font-semibold text-[#e8ece6]">
                    {score}
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        {/* Clock, Leaks & Pills */}
        <section className="kyoto-surface flex flex-col gap-4 p-5">
          {(forensics.decidedGames > 0 || forensics.worstPhase) && (
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-2">
              <div title="Percentage of games lost on time" className="kyoto-inset px-3.5 py-2.5">
                <div className="text-[11px] text-[#85948b]">Flag</div>
                <div
                  className={`mt-0.5 font-mono text-lg font-semibold ${
                    forensics.flagRatePct >= 15 ? 'text-[#d96b52]' : 'text-[#e8ece6]'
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
                title="Win conversion from big advantage — click to drill"
                className="kyoto-inset px-3.5 py-2.5 text-left transition hover:bg-[#151c19] cursor-pointer"
              >
                <div className="text-[11px] text-[#85948b]">Convert</div>
                <div
                  className={`mt-0.5 font-mono text-lg font-semibold ${
                    forensics.conversionRatePct !== null && forensics.conversionRatePct < 70
                      ? 'text-[#d96b52]'
                      : 'text-[#7fb069]'
                  }`}
                >
                  {forensics.conversionRatePct !== null ? `${forensics.conversionRatePct}%` : '—'}
                </div>
              </button>
              <div title="Average clock remaining at Move 15" className="kyoto-inset px-3.5 py-2.5">
                <div className="text-[11px] text-[#85948b]">M15 Clock</div>
                <div
                  className={`mt-0.5 font-mono text-lg font-semibold ${
                    forensics.avgMove15ClockPct !== null && forensics.avgMove15ClockPct < 65
                      ? 'text-[#d4b483]'
                      : 'text-[#e8ece6]'
                  }`}
                >
                  {forensics.avgMove15ClockPct !== null ? `${forensics.avgMove15ClockPct}%` : '—'}
                </div>
              </div>
              <div title="Game phase with highest blunder rate" className="kyoto-inset px-3.5 py-2.5">
                <div className="text-[11px] text-[#85948b]">Phase Leak</div>
                <div className="mt-0.5 font-mono text-base font-semibold capitalize text-[#d96b52]">
                  {forensics.worstPhase ?? '—'}
                </div>
              </div>
            </div>
          )}

          {openingBaseline.trackedGames > 0 ? (
            <div className="kyoto-inset space-y-2 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[#e8ece6]">Opening Baseline</span>
                <span className="rounded-full bg-[#212c26] px-2 py-0.5 font-mono text-[10px] font-medium text-[#a8b5ac]">
                  Last {openingBaseline.trackedGames}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div
                  title={`Median move depth with <=1.2% win drop (GM <=0.5% depth: M${openingBaseline.medianGmFlawlessDepth ?? 0})`}
                >
                  <div className="text-[10px] text-[#85948b]">Flawless</div>
                  <div className="font-mono text-base font-semibold text-[#e8ece6]">
                    M{openingBaseline.medianFlawlessDepth ?? 0}
                  </div>
                </div>
                <div title="Average Lichess accuracy over Moves 1–12">
                  <div className="text-[10px] text-[#85948b]">M1–12 Acc</div>
                  <div
                    className={`font-mono text-base font-semibold ${
                      (openingBaseline.avgOpeningAccuracyPct ?? 0) >= 95
                        ? 'text-[#7fb069]'
                        : (openingBaseline.avgOpeningAccuracyPct ?? 0) >= 88
                          ? 'text-[#d4b483]'
                          : 'text-[#d96b52]'
                    }`}
                  >
                    {openingBaseline.avgOpeningAccuracyPct !== null
                      ? `${openingBaseline.avgOpeningAccuracyPct}%`
                      : '—'}
                  </div>
                </div>
                <div
                  title={`Games flawless through Move 8 (through Move 12: ${
                    openingBaseline.flawlessTo12Pct !== null
                      ? `${openingBaseline.flawlessTo12Pct}%`
                      : '—'
                  })`}
                >
                  <div className="text-[10px] text-[#85948b]">To M8</div>
                  <div className="font-mono text-base font-semibold text-[#d4b483]">
                    {openingBaseline.flawlessTo8Pct !== null
                      ? `${openingBaseline.flawlessTo8Pct}%`
                      : '—'}
                  </div>
                </div>
              </div>
              {(openingBaseline.byColor.w.count > 0 || openingBaseline.byColor.b.count > 0) && (
                <div className="font-mono text-[10px] text-[#85948b]">
                  {openingBaseline.byColor.w.count > 0 && (
                    <span>
                      W M{openingBaseline.byColor.w.medianFlawless} ({openingBaseline.byColor.w.avgAcc}%)
                    </span>
                  )}
                  {openingBaseline.byColor.w.count > 0 && openingBaseline.byColor.b.count > 0 && (
                    <span> · </span>
                  )}
                  {openingBaseline.byColor.b.count > 0 && (
                    <span>
                      B M{openingBaseline.byColor.b.medianFlawless} ({openingBaseline.byColor.b.avgAcc}%)
                    </span>
                  )}
                </div>
              )}
            </div>
          ) : (
            games.some((g) => g.analyzed) && (
              <div className="kyoto-inset px-3.5 py-2.5 text-[11px] text-[#a8b5ac]">
                Opening baseline ready — re-scan games in Settings to measure Move 1–12 accuracy &amp; Flawless Depth.
              </div>
            )
          )}

          {(clockStats.taggedTotal > 0 ||
            forensics.tiltRematchLosses > 0 ||
            forensics.cascadeBlunders > 0 ||
            failureEntries.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {clockStats.impulseCount > 0 && (
                <span className="rounded-full bg-[#d4b483]/15 px-2.5 py-1 text-[11px] font-medium text-[#d4b483]">
                  Impulse <span className="ml-1 font-mono font-semibold">{clockStats.impulseCount}</span>
                </span>
              )}
              {clockStats.timeTroubleCount > 0 && (
                <span className="rounded-full bg-[#d96b52]/15 px-2.5 py-1 text-[11px] font-medium text-[#f08c75]">
                  Low clock <span className="ml-1 font-mono font-semibold">{clockStats.timeTroubleCount}</span>
                </span>
              )}
              {forensics.tiltRematchLosses > 0 && (
                <span className="rounded-full bg-[#d96b52]/15 px-2.5 py-1 text-[11px] font-medium text-[#f08c75]">
                  Tilt <span className="ml-1 font-mono font-semibold">{forensics.tiltRematchLosses}</span>
                </span>
              )}
              {forensics.cascadeBlunders > 0 && (
                <span className="rounded-full bg-[#d4b483]/15 px-2.5 py-1 text-[11px] font-medium text-[#d4b483]">
                  Cascade <span className="ml-1 font-mono font-semibold">{forensics.cascadeBlunders}</span>
                </span>
              )}
              {clockStats.recommendThinkLock && (profile.calibration.thinkLockSeconds ?? 0) === 0 && (
                <button
                  type="button"
                  onClick={async () => {
                    sfx.play('toggle');
                    await updateCalibration({ thinkLockSeconds: 5 });
                    await onRefreshData();
                  }}
                  className="rounded-full bg-[#7fb069]/20 px-2.5 py-1 text-[11px] font-semibold text-[#9ad082] transition hover:bg-[#7fb069]/30 cursor-pointer"
                >
                  Enable 5s Lock
                </button>
              )}
              {failureEntries.map(([mode, count]) => (
                <span
                  key={mode}
                  className="rounded-full bg-[#212c26] px-2.5 py-1 text-[11px] font-medium text-[#c5d1c9]"
                >
                  {FAILURE_PLAIN[mode] ?? mode}{' '}
                  <span className="ml-1 font-mono font-semibold text-[#f08c75]">{count}</span>
                </span>
              ))}
            </div>
          )}

          {openingLeaks.length > 0 && (
            <div className="space-y-1">
              <div className="mb-1.5 text-xs font-semibold text-[#a8b5ac]">Opening Leaks</div>
              {openingLeaks.map((leak) => {
                const formattedLeak = formatOpeningLeakLine(leak, notationStyle);
                return (
                  <div
                    key={leak.id}
                    className="flex items-center justify-between gap-2 border-b border-white/[0.06] py-2 text-xs last:border-b-0"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ring-1 ring-white/25 ${
                          leak.userColor === 'w' ? 'bg-[#e8ece6]' : 'bg-[#111614]'
                        }`}
                      />
                      <span className="flex min-w-0 items-center gap-1 font-mono text-[11px] text-[#d6dfd9]">
                        <span className="truncate">{formattedLeak.prefixText}</span>
                        <span className="shrink-0 font-semibold text-[#f08c75]">
                          {formattedLeak.playedMoveText}
                        </span>
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="font-mono text-[11px] text-[#a8b5ac]">
                        {leak.visits}× · {leak.scorePct}%
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          sfx.play('toggle');
                          onOpenLeakInLab(leak);
                        }}
                        className="rounded-full bg-[#212c26] px-2.5 py-1 text-[11px] font-medium text-[#e8ece6] transition hover:bg-[#7fb069] hover:text-[#111614] cursor-pointer"
                      >
                        Lab
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {aggregatedStructures.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {aggregatedStructures.map((s) => (
                <span
                  key={s.label}
                  title={s.label}
                  className="rounded-full bg-[#111614] px-2.5 py-1 text-[11px] text-[#c5d1c9]"
                >
                  <span className="mr-1 font-mono font-semibold text-[#d4b483]">{s.visits}×</span>
                  {shortStructure(s.label)}
                </span>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Games List */}
      <section className="kyoto-surface p-5">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-[15px] font-semibold text-[#e8ece6]">Games</span>
            <span className="font-mono text-xs text-[#85948b]">{games.length}</span>
          </div>
          <div className="flex items-center gap-2">
            {unanalyzedGames.length > 0 && (
              <button
                type="button"
                disabled={Boolean(mining)}
                onClick={() => remineGames(unanalyzedGames)}
                className="rounded-full bg-[#7fb069]/18 px-3 py-1 text-[11px] font-semibold text-[#9ad082] transition hover:bg-[#7fb069]/28 disabled:opacity-40 cursor-pointer"
              >
                Scan {unanalyzedGames.length}
              </button>
            )}
            {games.length > 10 && (
              <button
                type="button"
                onClick={() => setShowAllGames((s) => !s)}
                className="rounded-full bg-[#212c26] px-3 py-1 text-[11px] font-medium text-[#c5d1c9] hover:text-[#e8ece6] cursor-pointer"
              >
                {showAllGames ? 'Less' : `All (${games.length})`}
              </button>
            )}
          </div>
        </div>

        {games.length === 0 ? (
          <div className="py-6 text-center text-sm text-[#85948b]">No games yet</div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {(showAllGames ? games : games.slice(0, 10)).map((g) => {
              const stats = momentStatsByGame.get(g.id);
              const whiteName = g.white && g.white !== '?' ? g.white : 'White';
              const blackName = g.black && g.black !== '?' ? g.black : 'Black';
              return (
                <div
                  key={g.id}
                  className="flex items-center justify-between gap-3 py-2.5 text-[13px]"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        g.analyzed ? 'bg-[#7fb069]' : 'bg-[#d4b483]'
                      }`}
                    />
                    <span className="truncate font-medium text-[#e8ece6]">
                      {whiteName} vs {blackName}
                    </span>
                    {g.openingName && (
                      <span className="hidden truncate text-xs text-[#85948b] sm:inline">
                        {g.openingName}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {stats && stats.total > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          sfx.play('toggle');
                          onOpenGameInReview(g.id);
                        }}
                        title="Open in Review"
                        className={`flex h-6 items-center justify-center rounded-full px-2 font-mono text-[11px] font-semibold transition cursor-pointer ${
                          stats.pending > 0
                            ? 'bg-[#d96b52]/20 text-[#f08c75] hover:bg-[#d96b52]/30'
                            : 'bg-[#7fb069]/15 text-[#9ad082] hover:bg-[#7fb069]/25'
                        }`}
                      >
                        {stats.pending > 0 ? stats.pending : <Check className="h-3 w-3" />}
                      </button>
                    )}
                    <span className="hidden font-mono text-[11px] text-[#85948b] sm:inline">
                      {g.result}
                    </span>
                    {g.openingReport && (
                      <span
                        title={`Flawless to Move ${g.openingReport.flawlessMoves} · GM <=0.5% to Move ${g.openingReport.gmFlawlessMoves} · Moves 1–12 Acc ${g.openingReport.openingAccuracyPct}%`}
                        className={`hidden rounded-full px-2 py-0.5 font-mono text-[10px] font-medium sm:inline ${
                          g.openingReport.openingAccuracyPct >= 95
                            ? 'bg-[#7fb069]/15 text-[#9ad082]'
                            : g.openingReport.openingAccuracyPct >= 88
                              ? 'bg-[#d4b483]/15 text-[#d4b483]'
                              : 'bg-[#d96b52]/15 text-[#f08c75]'
                        }`}
                      >
                        M{g.openingReport.flawlessMoves} · {Math.round(g.openingReport.openingAccuracyPct)}%
                      </span>
                    )}
                    {g.analyzed && (
                      <span
                        title={
                          g.analysisVersion === 2 && g.analysisDepth
                            ? `MultiPV deep scan (depth ${g.analysisDepth})`
                            : 'Legacy shallow scan — re-scan for MultiPV precomputed lines'
                        }
                        className={`hidden rounded-full px-2 py-0.5 font-mono text-[10px] font-medium sm:inline ${
                          g.analysisVersion === 2
                            ? 'bg-[#7fb069]/15 text-[#9ad082]'
                            : 'bg-[#d4b483]/15 text-[#d4b483]'
                        }`}
                      >
                        {g.analysisVersion === 2 && g.analysisDepth ? `d${g.analysisDepth}` : 'old'}
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={Boolean(mining)}
                      onClick={() => remineGames([g])}
                      title="Re-scan game"
                      aria-label={`Re-scan ${whiteName} vs ${blackName}`}
                      className="flex h-7 w-7 items-center justify-center rounded-full bg-[#212c26] text-[#a8b5ac] transition hover:bg-[#2a3730] hover:text-[#e8ece6] disabled:opacity-35 cursor-pointer"
                    >
                      <RotateCcw className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      disabled={Boolean(mining)}
                      onClick={async () => {
                        sfx.play('toggle');
                        await deleteGameAndMoments(g.id);
                        await onRefreshData();
                      }}
                      title="Delete game"
                      aria-label={`Delete ${whiteName} vs ${blackName}`}
                      className="flex h-7 w-7 items-center justify-center rounded-full text-[#85948b] transition hover:bg-[#d96b52]/20 hover:text-[#f08c75] disabled:opacity-35 cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
