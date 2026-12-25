import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BarChart3,
  BookOpen,
  Compass,
  History,
  MoreHorizontal,
} from 'lucide-react';
import { db } from '../db/database';
import {
  auditGameAgainstRepertoire,
  bandLabel,
  bandTooltip,
  runRepertoireDoctor,
} from '../engine/openingClosedLoop';
import {
  loadCompiledRepertoire,
  loadOpeningManifest,
  ensureOpeningProgressVersion,
} from '../engine/openingLoader';
import {
  buildActiveGameLeakMap,
  computePersonalPaceMs,
  applySrsAttempt,
  summarizeSrsState,
} from '../engine/openingSrs';
import { applyOpeningOverlay } from '../engine/openingOverlay';
import {
  recommendBandForElo,
} from '../engine/openingTrainer';
import { sfx } from '../engine/soundHaptics';
import type {
  CompiledRepertoire,
  CustomRepertoireRecord,
  GameRecord,
  NoveltyRecord,
  OpeningBandId,
  OpeningManifest,
  RepertoireProgressRecord,
  ReviewLogRecord,
} from '../types';
import { BrowseView } from './openings/BrowseView';
import {
  friendlyRepName,
  InfoTooltip,
  loadPracticeOptions,
  PillSelect,
  savePracticeOptions,
  type PracticeOptions,
} from './openings/openingsUi';
import { PracticeView } from './openings/PracticeView';
import { RecentGamesView } from './openings/RecentGamesView';
import { StatsView } from './openings/StatsView';

interface OpeningsArenaProps {
  games: GameRecord[];
  novelties?: NoveltyRecord[];
  reviewLogs?: ReviewLogRecord[];
  userElo?: number | null;
  eloSource?: GameRecord['source'] | null;
  onRefreshData?: () => Promise<void>;
}

type OpeningView = 'practice' | 'browse' | 'recent' | 'stats';

const BAND_ORDER: OpeningBandId[] = ['b1', 'b2', 'b3', 'b4'];
const BAND_STORAGE_KEY = 'elo_go_upp_opening_band';

export const OpeningsArena: React.FC<OpeningsArenaProps> = ({
  games,
  novelties = [],
  reviewLogs = [],
  userElo,
  eloSource,
  onRefreshData,
}) => {
  const [manifest, setManifest] = useState<OpeningManifest | null>(null);
  const [loadingManifest, setLoadingManifest] = useState(true);
  const [selectedRepId, setSelectedRepId] = useState<string | null>(null);
  const [rep, setRep] = useState<CompiledRepertoire | null>(null);
  const [loadingRep, setLoadingRep] = useState(false);

  const recommendedBand = useMemo(
    () => recommendBandForElo(userElo, eloSource),
    [userElo, eloSource]
  );

  const [band, setBand] = useState<OpeningBandId>(() => {
    try {
      const raw = window.localStorage.getItem(BAND_STORAGE_KEY);
      if (raw === 'b1' || raw === 'b2' || raw === 'b3' || raw === 'b4') return raw;
    } catch {
      // ignore storage errors
    }
    return recommendBandForElo(userElo, eloSource);
  });

  const [options, setOptions] = useState<PracticeOptions>(() => loadPracticeOptions());
  const [view, setView] = useState<OpeningView>('practice');
  const [moreOpen, setMoreOpen] = useState(false);
  const [focusNodeKey, setFocusNodeKey] = useState<string | null>(null);

  const [progressRows, setProgressRows] = useState<RepertoireProgressRecord[]>([]);
  const [customReps, setCustomReps] = useState<CustomRepertoireRecord[]>([]);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(BAND_STORAGE_KEY, band);
    } catch {
      // ignore storage errors
    }
  }, [band]);

  useEffect(() => {
    savePracticeOptions(options);
  }, [options]);

  useEffect(() => {
    if (!moreOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false);
    };
    const onPointerDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [moreOpen]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await ensureOpeningProgressVersion(() => db.repertoireProgress.clear());
        const [prog, cust] = await Promise.all([
          db.repertoireProgress.toArray(),
          db.customRepertoires.toArray(),
        ]);
        if (!cancelled) {
          setProgressRows(prog);
          setCustomReps(cust);
        }
      } catch {
        // ignore on fresh schema
      }
    })();
    (async () => {
      setLoadingManifest(true);
      const m = await loadOpeningManifest();
      if (cancelled) return;
      setManifest(m);
      if (m && m.repertoires.length > 0) {
        setSelectedRepId((prev) => prev ?? m.repertoires[0].id);
      }
      setLoadingManifest(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selectedRepId || !manifest) return;
    const entry = manifest.repertoires.find((r) => r.id === selectedRepId);
    if (!entry) return;
    let cancelled = false;
    (async () => {
      setLoadingRep(true);
      const loaded = await loadCompiledRepertoire(entry.file);
      if (cancelled) return;
      setRep(loaded);
      setFocusNodeKey(null);
      setLoadingRep(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedRepId, manifest]);

  const hasFutureOpeningDue = useMemo(
    () => progressRows.some((r) => r.due > nowTick),
    [progressRows, nowTick]
  );

  useEffect(() => {
    if (!hasFutureOpeningDue) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, [hasFutureOpeningDue]);

  const progressMap = useMemo(() => {
    const map = new Map<string, RepertoireProgressRecord>();
    for (const r of progressRows) map.set(r.id, r);
    return map;
  }, [progressRows]);

  const effectiveRep = useMemo(
    () => (rep ? applyOpeningOverlay(rep, customReps, novelties).rep : null),
    [rep, customReps, novelties]
  );

  const paceMs = useMemo(() => computePersonalPaceMs(progressRows), [progressRows]);

  const srsSummary = useMemo(
    () =>
      effectiveRep
        ? summarizeSrsState(effectiveRep, progressMap, paceMs, nowTick)
        : { learned: 0, total: 0, due: 0, troubleCount: 0, troubleNodes: [] },
    [effectiveRep, progressMap, paceMs, nowTick]
  );

  const gameLeakMap = useMemo(
    () => (effectiveRep ? buildActiveGameLeakMap(games, effectiveRep, progressMap) : new Map()),
    [games, effectiveRep, progressMap]
  );

  const recentDeviationsCount = useMemo(() => {
    if (!effectiveRep) return 0;
    let count = 0;
    for (const g of games) {
      const a = auditGameAgainstRepertoire(g, effectiveRep, progressMap);
      if (a && a.exitReason !== 'completed') count++;
      if (count >= 12) break;
    }
    return count;
  }, [games, effectiveRep, progressMap]);

  const doctorWhite = useMemo(() => runRepertoireDoctor(games, 'w'), [games]);
  const doctorBlack = useMemo(() => runRepertoireDoctor(games, 'b'), [games]);

  const userPatchesCount = customReps.find((c) => c.repId === effectiveRep?.id)?.patches.length ?? 0;

  const handleSaveSrsRecord = async (updated: RepertoireProgressRecord) => {
    await db.repertoireProgress.put(updated);
    setProgressRows((prev) => [...prev.filter((r) => r.id !== updated.id), updated]);
    void onRefreshData?.();
  };

  const handleOverrideMove = async (nodeKey: string, uci: string) => {
    if (!effectiveRep) return;
    const id = `${effectiveRep.id}|${nodeKey}`;
    const existing = progressMap.get(id);
    const node = effectiveRep.nodes[nodeKey];
    const scheduled = applySrsAttempt({
      existing,
      repId: effectiveRep.id,
      nodeKey,
      mode: 'unguided',
      outcome: 'perfect',
      elapsedMs: paceMs,
      paceMs,
      ply: node?.ply ?? 4,
      now: new Date(),
    }).record;
    const next: RepertoireProgressRecord = {
      ...scheduled,
      overrideMoveUci: uci,
    };
    await db.repertoireProgress.put(next);
    setProgressRows((prev) => [...prev.filter((r) => r.id !== id), next]);
    sfx.play('solve');
    void onRefreshData?.();
  };

  const handleResetAllOpeningProgress = async () => {
    await db.repertoireProgress.clear();
    setProgressRows([]);
    setFocusNodeKey(null);
    sfx.play('toggle');
    void onRefreshData?.();
  };

  const selectMoreView = (target: OpeningView) => {
    sfx.play('toggle');
    setView(target);
    setMoreOpen(false);
  };

  if (loadingManifest) {
    return (
      <div className="kyoto-surface flex h-64 items-center justify-center text-sm text-[#a8b5ac]">
        Loading your openings…
      </div>
    );
  }

  if (!manifest || manifest.repertoires.length === 0) {
    return (
      <section className="kyoto-surface space-y-4 p-6">
        <div className="flex items-center gap-2 text-[#e8ece6]">
          <BookOpen className="h-5 w-5 text-[#7fb069]" />
          <h1 className="text-lg font-semibold">Openings</h1>
        </div>
        <p className="text-sm text-[#a8b5ac]">
          No opening pack is installed yet in{' '}
          <code className="font-mono text-[#d4b483]">public/openings/</code>. Once an opening pack is
          added, you can practice full lines right here offline.
        </p>
        <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
          {[doctorWhite, doctorBlack].map((doc) => (
            <div key={doc.color} className="kyoto-inset space-y-1.5 p-4 text-xs">
              <div className="flex items-center justify-between font-semibold text-[#e8ece6]">
                <span>{doc.color === 'w' ? 'As White' : 'As Black'}</span>
                <span className="font-mono text-[#d4b483]">{doc.gamesCount} games</span>
              </div>
              <div className="text-[#a8b5ac]">{doc.recommendation}</div>
              {doc.topFirstMoves.length > 0 && (
                <div className="font-mono text-[11px] text-[#85948b]">
                  {doc.topFirstMoves.map((m) => `${m.san} (${m.count}× · ${m.scorePct}%)`).join(' · ')}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>
    );
  }

  const learnedPct =
    srsSummary.total > 0 ? Math.min(100, (srsSummary.learned / srsSummary.total) * 100) : 0;

  return (
    <div className="space-y-3.5">
      {/* Compact Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <PillSelect
            ariaLabel="Opening"
            value={selectedRepId ?? manifest.repertoires[0].id}
            options={manifest.repertoires.map((entry) => ({
              value: entry.id,
              label: friendlyRepName(entry.id, entry.name),
              dotColor: entry.color,
            }))}
            onChange={(nextId) => {
              sfx.play('toggle');
              setSelectedRepId(nextId);
            }}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Opponents rating dropdown + tooltip */}
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-[#85948b]">Opponents:</span>
            <PillSelect
              ariaLabel="Opponent rating level"
              value={band}
              mono
              align="right"
              options={BAND_ORDER.map((b) => ({
                value: b,
                label: bandLabel(b),
                hint: userElo != null && b === recommendedBand ? '• you' : undefined,
              }))}
              onChange={(nextBand) => {
                sfx.play('toggle');
                setBand(nextBand);
              }}
            />
            <InfoTooltip text={bandTooltip()} />
          </div>

          {/* More menu */}
          <div ref={moreMenuRef} className="relative">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => {
                sfx.play('toggle');
                setMoreOpen((o) => !o);
              }}
              className={`flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition cursor-pointer ${
                view !== 'practice' || moreOpen
                  ? 'bg-[#2a3730] text-[#e8ece6] ring-1 ring-white/15'
                  : 'bg-[#18201c] text-[#b8c6bd] ring-1 ring-white/10 hover:bg-[#212c26] hover:text-[#e8ece6]'
              }`}
            >
              <MoreHorizontal className="h-4 w-4" />
              More
            </button>

            {moreOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full z-40 mt-2 w-56 rounded-2xl bg-[#212c26] p-1.5 text-xs shadow-2xl ring-1 ring-white/10"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => selectMoreView('browse')}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition cursor-pointer ${
                    view === 'browse'
                      ? 'bg-[#2a3730] font-semibold text-[#7fb069]'
                      : 'text-[#e8ece6] hover:bg-[#2a3730]'
                  }`}
                >
                  <Compass className="h-3.5 w-3.5 shrink-0" />
                  Browse moves
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => selectMoreView('recent')}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition cursor-pointer ${
                    view === 'recent'
                      ? 'bg-[#2a3730] font-semibold text-[#7fb069]'
                      : 'text-[#e8ece6] hover:bg-[#2a3730]'
                  }`}
                >
                  <span className="inline-flex items-center gap-2.5">
                    <History className="h-3.5 w-3.5 shrink-0" />
                    Check my recent games
                  </span>
                  {recentDeviationsCount > 0 && (
                    <span className="rounded-full bg-[#d4b483]/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#d4b483]">
                      {recentDeviationsCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => selectMoreView('stats')}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition cursor-pointer ${
                    view === 'stats'
                      ? 'bg-[#2a3730] font-semibold text-[#7fb069]'
                      : 'text-[#e8ece6] hover:bg-[#2a3730]'
                  }`}
                >
                  <BarChart3 className="h-3.5 w-3.5 shrink-0" />
                  Detailed stats
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Single progress bar */}
      {rep && (
        <div className="flex flex-wrap items-center gap-3 px-1">
          <div className="h-1.5 w-36 overflow-hidden rounded-full bg-[#212c26] sm:w-48">
            <div
              className="h-full rounded-full bg-[#7fb069] transition-[width] duration-300"
              style={{ width: `${learnedPct}%` }}
            />
          </div>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-[#a8b5ac]">
            <span>
              <span className="font-mono font-medium text-[#e8ece6]">{srsSummary.learned}</span> of{' '}
              <span className="font-mono">{srsSummary.total}</span> learned
            </span>
            <span className="text-[#85948b]">·</span>
            {srsSummary.due > 0 ? (
              <span className="text-[#d4b483]">
                <span className="font-mono font-medium">{srsSummary.due}</span> due
              </span>
            ) : srsSummary.learned === 0 ? (
              <span className="text-[#85948b]">Ready to start</span>
            ) : (
              <span className="text-[#85948b]">All caught up</span>
            )}
            {srsSummary.troubleCount > 0 && (
              <>
                <span className="text-[#85948b]">·</span>
                <button
                  type="button"
                  onClick={() => {
                    sfx.play('toggle');
                    setView('stats');
                  }}
                  className="font-medium text-[#f08c75] underline decoration-[#f08c75]/40 underline-offset-2 transition hover:text-[#f5a491] cursor-pointer"
                >
                  <span className="font-mono">{srsSummary.troubleCount}</span>{' '}
                  trouble {srsSummary.troubleCount === 1 ? 'spot' : 'spots'}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Back to practice link when in a secondary view */}
      {view !== 'practice' && (
        <div>
          <button
            type="button"
            onClick={() => {
              sfx.play('toggle');
              setView('practice');
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#18201c] px-3 text-xs font-medium text-[#b8c6bd] transition hover:bg-[#212c26] hover:text-[#e8ece6] cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to practice
          </button>
        </div>
      )}

      {/* Active view */}
      {loadingRep || !effectiveRep ? (
        <div className="kyoto-surface flex h-64 items-center justify-center text-sm text-[#a8b5ac]">
          Loading opening moves…
        </div>
      ) : view === 'practice' ? (
        <PracticeView
          rep={effectiveRep}
          band={band}
          progressMap={progressMap}
          paceMs={paceMs}
          gameLeakMap={gameLeakMap}
          options={options}
          onChangeOptions={setOptions}
          onSaveProgress={handleSaveSrsRecord}
          onOverrideMove={handleOverrideMove}
          focusNodeKey={focusNodeKey}
          onClearFocus={() => setFocusNodeKey(null)}
        />
      ) : view === 'browse' ? (
        <BrowseView rep={effectiveRep} band={band} />
      ) : view === 'recent' ? (
        <RecentGamesView
          games={games}
          rep={effectiveRep}
          progressMap={progressMap}
          customReps={customReps}
          onCustomRepsChange={setCustomReps}
          onSaveProgress={handleSaveSrsRecord}
          onPracticeNode={(nodeKey) => {
            setFocusNodeKey(nodeKey);
            setView('practice');
          }}
        />
      ) : (
        <StatsView
          rep={effectiveRep}
          band={band}
          games={games}
          progressRows={progressRows}
          reviewLogs={reviewLogs}
          userPatchesCount={userPatchesCount}
          paceMs={paceMs}
          troubleNodes={srsSummary.troubleNodes}
          onPracticeNode={(nodeKey) => {
            setFocusNodeKey(nodeKey);
            setView('practice');
          }}
          onResetAllProgress={handleResetAllOpeningProgress}
        />
      )}
    </div>
  );
};
