import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Flame, RotateCcw } from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../components/ChessBoard';
import { loadLazyPuzzlePool } from '../data/puzzlePool';
import { CORE_CORPUS } from '../data/tacticsCorpus';
import { db } from '../db/database';
import { recordPillarEvidence } from '../engine/learnerModel';
import { formatMove, useNotationStyle } from '../engine/notation';
import { seedCacheFromPrecomputed } from '../engine/positionCache';
import { judgeStandardPuzzleMove } from '../engine/puzzleJudge';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';
import { stockfish } from '../engine/stockfish';
import {
  advanceWoodpeckerProgress,
  buildWoodpeckerSet,
  computeCycleTargetSec,
  extractWeakMotifsFromFsrs,
  prepareCycleBoard,
} from '../engine/woodpecker';
import type {
  Color,
  FsrsCardRecord,
  MomentRecord,
  WoodpeckerCycleStat,
  WoodpeckerSetRecord,
} from '../types';

interface WoodpeckerSprintProps {
  moments: MomentRecord[];
  woodpeckerSets: WoodpeckerSetRecord[];
  fsrsCards?: FsrsCardRecord[];
  targetRating: number;
  onRefreshData: () => Promise<void>;
}

const EMPTY_SHAPES: DrawShape[] = [];
const MAX_STRIKES = 2;

export const WoodpeckerSprint: React.FC<WoodpeckerSprintProps> = ({
  moments,
  woodpeckerSets,
  fsrsCards = [],
  targetRating,
  onRefreshData,
}) => {
  const notationStyle = useNotationStyle();
  const activeSet = woodpeckerSets[0] ?? null;

  const [setSize, setSetSize] = useState<16 | 24 | 32>(24);
  const [buildMode, setBuildMode] = useState<'all' | 'weak_motifs'>('all');
  const [building, setBuilding] = useState(false);
  const [cycleToast, setCycleToast] = useState<WoodpeckerCycleStat | null>(null);
  const weakMotifs = useMemo(() => extractWeakMotifsFromFsrs(fsrsCards), [fsrsCards]);

  const currentItem = activeSet ? activeSet.items[activeSet.currentIndex] : undefined;
  const prepared = useMemo(
    () =>
      activeSet && currentItem
        ? prepareCycleBoard(currentItem, activeSet.currentCycle)
        : null,
    [activeSet?.id, activeSet?.currentCycle, activeSet?.currentIndex, currentItem?.id]
  );

  const [fen, setFen] = useState<string>(new Chess().fen());
  const [orientation, setOrientation] = useState<Color>('w');
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [activePv, setActivePv] = useState<string[]>([]);
  const [pvStep, setPvStep] = useState(0);
  const [pliesProved, setPliesProved] = useState(0);
  const [strikes, setStrikes] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const [snapVersion, setSnapVersion] = useState(0);

  const startedAtRef = useRef<number>(performance.now());
  const activeRunIdRef = useRef(0);
  const judgeAbortRef = useRef<AbortController | null>(null);
  const boardKey = activeSet && currentItem ? `${activeSet.id}|${activeSet.currentCycle}|${activeSet.currentIndex}|${currentItem.id}` : '';

  useEffect(() => {
    return () => {
      activeRunIdRef.current++;
      judgeAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!prepared) return;
    activeRunIdRef.current++;
    judgeAbortRef.current?.abort();
    judgeAbortRef.current = null;
    setFen(prepared.fen);
    try {
      setOrientation(new Chess(prepared.fen).turn() as Color);
    } catch {
      setOrientation('w');
    }
    setLastMove(undefined);
    setActivePv(prepared.pvUci);
    setPvStep(0);
    setPliesProved(0);
    setStrikes(0);
    setElapsedSec(0);
    setFeedback(null);
    setCheckingEngine(false);
    setSnapVersion((v) => v + 1);
    startedAtRef.current = performance.now();

    if (prepared.transformed === 'NONE' && currentItem?.precomputedLines) {
      seedCacheFromPrecomputed(
        prepared.fen,
        currentItem.precomputedLines,
        currentItem.precomputedBranches
      );
    }
    const controller = new AbortController();
    if (prepared.transformed !== 'NONE' || !currentItem?.precomputedLines?.length) {
      void stockfish.warmPosition(prepared.fen, {
        depth: 15,
        multiPv: 4,
        movetime: 1400,
        signal: controller.signal,
      });
    }
    return () => {
      controller.abort();
    };
  }, [boardKey]);

  useEffect(() => {
    if (!prepared || checkingEngine) return;
    const id = window.setInterval(() => {
      setElapsedSec(Math.round(((performance.now() - startedAtRef.current) / 1000) * 10) / 10);
    }, 200);
    return () => window.clearInterval(id);
  }, [boardKey, checkingEngine]);

  const handleBuildNewSet = async (size: 16 | 24 | 32 = setSize) => {
    setBuilding(true);
    setCycleToast(null);
    try {
      const lazy = await loadLazyPuzzlePool();
      const seen = new Set(CORE_CORPUS.map((c) => c.id));
      const merged = [...CORE_CORPUS];
      for (const item of lazy) {
        if (!seen.has(item.id)) {
          merged.push(item);
          seen.add(item.id);
        }
      }
      const nextSet = buildWoodpeckerSet({
        moments,
        libraryPool: merged,
        targetRating,
        size,
        focusMotifs: buildMode === 'weak_motifs' ? weakMotifs : undefined,
      });
      await db.woodpeckerSets.put(nextSet);
      sfx.play('solve');
      await onRefreshData();
    } finally {
      setBuilding(false);
    }
  };

  const recordOutcome = async (solved: boolean) => {
    if (!activeSet) return;
    const sec = Math.max(0.2, Math.round(((performance.now() - startedAtRef.current) / 1000) * 10) / 10);
    const { updated, cycleCompleted } = advanceWoodpeckerProgress(activeSet, solved, sec);
    await db.woodpeckerSets.put(updated);
    await recordPillarEvidence('tacticalSpeed', {
      solved,
      quality: solved ? 'good' : 'fail',
      source: 'drill',
      legacyDnaKey: 'isomorphicTransfer',
      legacyDelta: solved ? 12 : -6,
    });
    if (cycleCompleted) {
      setCycleToast(cycleCompleted);
      if (cycleCompleted.cycle === 3 && db?.trainingSessions && typeof db.trainingSessions.put === 'function') {
        await db.trainingSessions
          .put({
            id: `woodpecker-${updated.id}`,
            mode: 'woodpecker',
            startedAt: updated.createdAt,
            completedAt: cycleCompleted.completedAt,
            accuracyPct: cycleCompleted.accuracyPct,
            itemsCompleted: updated.items.length * 3,
            summary: {
              finalMedianSec: cycleCompleted.medianSec,
              setSize: updated.items.length,
            },
          })
          .catch(() => undefined);
      }
    }
    await onRefreshData();
  };

  const handleMove = async (from: string, to: string, promotion?: string) => {
    if (!prepared || !activeSet || checkingEngine) {
      setSnapVersion((v) => v + 1);
      return;
    }

    const runId = ++activeRunIdRef.current;
    judgeAbortRef.current?.abort();
    const controller = new AbortController();
    judgeAbortRef.current = controller;

    const targetUserPlies = Math.max(1, Math.min(2, Math.ceil(prepared.pvUci.length / 2)));
    setCheckingEngine(true);
    try {
      const res = await judgeStandardPuzzleMove({
        fen,
        from,
        to,
        promotion,
        sideToPlay: orientation,
        activePv,
        pvStep,
        pliesProved,
        targetUserPlies,
        toleranceWinPct: 2.5,
        startFen: prepared.fen,
        canNudge: false,
        precomputedLines: prepared.transformed === 'NONE' ? currentItem?.precomputedLines : undefined,
        precomputedBranches: prepared.transformed === 'NONE' ? currentItem?.precomputedBranches : undefined,
        signal: controller.signal,
      });
      if (runId !== activeRunIdRef.current) return;

      if (res.outcome === 'illegal') {
        setSnapVersion((v) => v + 1);
        return;
      }
      if (res.outcome === 'engine_error') {
        setSnapVersion((v) => v + 1);
        setFeedback({ type: 'info', text: res.message });
        return;
      }

      if (res.outcome === 'wrong' || res.outcome === 'playable') {
        sfx.play('wrong');
        setSnapVersion((v) => v + 1);
        const nextStrikes = strikes + 1;
        setStrikes(nextStrikes);
        if (nextStrikes >= MAX_STRIKES) {
          setFeedback({ type: 'err', text: `Missed (${formatMove(res.move, { style: notationStyle })}) — advancing` });
          await recordOutcome(false);
        } else {
          setFeedback({ type: 'err', text: `${formatMove(res.move, { style: notationStyle })} — 1 try left` });
        }
        return;
      }

      playChessMoveSound(res.move, res.inCheck);
      setFen(res.nextFen);
      setLastMove(res.oppLastMove ?? res.lastMove);

      if (res.outcome === 'solved') {
        sfx.play('solve');
        setFeedback({ type: 'ok', text: `Clean (${elapsedSec.toFixed(1)}s)` });
        await recordOutcome(true);
        return;
      }

      setPliesProved(res.nextPliesProved);
      setActivePv(res.nextActivePv);
      setPvStep(res.nextPvStep);
      setFeedback({ type: 'info', text: 'Keep going...' });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (runId === activeRunIdRef.current) {
        setSnapVersion((v) => v + 1);
        setFeedback({ type: 'info', text: 'Engine busy — try again' });
      }
    } finally {
      if (runId === activeRunIdRef.current) {
        setCheckingEngine(false);
        judgeAbortRef.current = null;
      }
    }
  };

  if (activeSet?.completedAt) {
    return (
      <div className="kyoto-surface mx-auto max-w-md space-y-5 p-6 text-center">
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-[#7fb069]/18 text-[#7fb069]">
          <Flame className="h-5 w-5" />
        </div>
        <h3 className="text-lg font-semibold text-[#e8ece6]">Set complete</h3>
        <div className="flex flex-wrap justify-center gap-2 font-mono text-xs text-[#d4b483]">
          {activeSet.cycleHistory.map((h, i) => (
            <span key={`${h.cycle}-${i}`} className="rounded-full bg-[#111614] px-3 py-1">
              C{h.cycle} {h.medianSec}s ({h.accuracyPct}%)
            </span>
          ))}
        </div>
        <button
          type="button"
          disabled={building}
          onClick={() => handleBuildNewSet(setSize)}
          className="rounded-full bg-[#7fb069] px-6 py-2.5 text-xs font-semibold text-[#111614] transition hover:brightness-105 disabled:opacity-50 cursor-pointer"
        >
          {building ? 'Building...' : 'Start New Set'}
        </button>
      </div>
    );
  }

  if (!activeSet || !prepared || !currentItem) {
    return (
      <div className="kyoto-surface mx-auto max-w-md space-y-5 p-6 text-center">
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-[#212c26] text-[#d4b483]">
          <Flame className="h-5 w-5" />
        </div>
        <h3 className="text-xl font-semibold text-[#e8ece6]">Speed Cycles</h3>
        <div className="flex justify-center gap-1.5 text-[11px] text-[#a8b5ac]">
          <span className="rounded-full bg-[#111614] px-2.5 py-1">C1 Normal</span>
          <span className="rounded-full bg-[#111614] px-2.5 py-1">C2 Flipped</span>
          <span className="rounded-full bg-[#111614] px-2.5 py-1">C3 Mirrored</span>
        </div>
        {weakMotifs.length > 0 && (
          <div className="inline-flex rounded-full bg-[#111614] p-1 text-[11px]">
            <button
              type="button"
              onClick={() => {
                sfx.play('toggle');
                setBuildMode('all');
              }}
              className={`rounded-full px-3 py-1 font-medium cursor-pointer ${
                buildMode === 'all' ? 'bg-[#2a3730] text-[#e8ece6]' : 'text-[#a8b5ac]'
              }`}
            >
              All Tactics
            </button>
            <button
              type="button"
              onClick={() => {
                sfx.play('toggle');
                setBuildMode('weak_motifs');
              }}
              className={`rounded-full px-3 py-1 font-medium cursor-pointer ${
                buildMode === 'weak_motifs' ? 'bg-[#7fb069] font-semibold text-[#111614]' : 'text-[#a8b5ac]'
              }`}
            >
              Weak Motifs
            </button>
          </div>
        )}
        <div className="inline-flex rounded-full bg-[#111614] p-1 text-xs">
          {([16, 24, 32] as const).map((sz) => (
            <button
              key={sz}
              type="button"
              onClick={() => {
                sfx.play('toggle');
                setSetSize(sz);
              }}
              className={`rounded-full px-4 py-1.5 font-mono font-semibold transition cursor-pointer ${
                setSize === sz ? 'bg-[#7fb069] text-[#111614]' : 'text-[#a8b5ac] hover:text-[#e8ece6]'
              }`}
            >
              {sz}
            </button>
          ))}
        </div>
        <div>
          <button
            type="button"
            disabled={building}
            onClick={() => handleBuildNewSet(setSize)}
            className="rounded-full bg-[#7fb069] px-6 py-2.5 text-xs font-semibold text-[#111614] transition hover:brightness-105 disabled:opacity-50 cursor-pointer"
          >
            {building ? 'Building...' : `Start ${setSize}-Board Set`}
          </button>
        </div>
      </div>
    );
  }

  const targetSec = computeCycleTargetSec(activeSet.cycleHistory, activeSet.currentCycle);
  const overPace = elapsedSec > targetSec;

  return (
    <div className="space-y-4">
      {cycleToast && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[#7fb069]/18 px-4 py-2.5 text-xs text-[#9ad082]">
          <span>
            Cycle {cycleToast.cycle} · <strong>{cycleToast.medianSec}s</strong> ·{' '}
            <strong>{cycleToast.accuracyPct}%</strong>
          </span>
          <button
            type="button"
            onClick={() => setCycleToast(null)}
            className="rounded-full bg-[#111614]/40 px-2.5 py-0.5 text-[11px] font-medium hover:text-[#e8ece6] cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {activeSet.cycleHistory.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {activeSet.cycleHistory.map((h, i) => (
            <span
              key={`${h.cycle}-${h.completedAt}-${i}`}
              className="rounded-full bg-[#18201c] px-3 py-1 font-mono text-[#d4b483]"
            >
              C{h.cycle}: {h.medianSec}s ({h.accuracyPct}%)
            </span>
          ))}
          {Date.now() - activeSet.cycleHistory[activeSet.cycleHistory.length - 1].completedAt <
            20 * 3_600_000 && (
            <span className="rounded-full bg-[#212c26] px-2.5 py-1 text-[#a8b5ac]">
              Best spaced 24h apart
            </span>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
        <div className="flex w-full flex-col items-center">
          <ChessBoard
            fen={fen}
            orientation={orientation}
            mode={checkingEngine ? 'viewOnly' : 'play'}
            interactiveColor={orientation}
            lastMove={lastMove}
            shapes={EMPTY_SHAPES}
            onMove={handleMove}
            boardSyncKey={snapVersion}
            sizeClass="w-full max-w-[540px]"
          />
        </div>

        <div className="kyoto-surface min-w-0 space-y-4 p-5">
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <div className="text-xl font-semibold text-[#e8ece6]">
                Cycle {activeSet.currentCycle} / 3
              </div>
              <div className="mt-0.5 text-xs text-[#a8b5ac]">
                {activeSet.currentIndex + 1} / {activeSet.items.length}
                {prepared.transformed === 'COLOR_FLIP'
                  ? ' · Flipped'
                  : prepared.transformed === 'FILE_MIRROR'
                    ? ' · Mirrored'
                    : ''}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2 font-mono text-xs">
              <span className="rounded-full bg-[#111614] px-2.5 py-1 text-[#a8b5ac]">
                ≤{targetSec}s
              </span>
              <span
                className={`rounded-full px-3 py-1 font-semibold ${
                  overPace
                    ? 'bg-[#d96b52]/20 text-[#f08c75]'
                    : 'bg-[#7fb069]/20 text-[#9ad082]'
                }`}
              >
                {elapsedSec.toFixed(1)}s
              </span>
            </div>
          </div>

          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#212c26]">
            <div
              className="h-full rounded-full bg-[#7fb069] transition-all"
              style={{
                width: `${Math.round((activeSet.currentIndex / Math.max(1, activeSet.items.length)) * 100)}%`,
              }}
            />
          </div>

          <div className="flex items-center justify-between text-xs text-[#a8b5ac]">
            <span>{orientation === 'w' ? 'White' : 'Black'}</span>
            <span className="font-mono">{MAX_STRIKES - strikes} tries</span>
          </div>

          {feedback && (
            <div
              className={`rounded-xl px-3.5 py-2 text-xs font-medium ${
                feedback.type === 'ok'
                  ? 'bg-[#7fb069]/18 text-[#9ad082]'
                  : feedback.type === 'err'
                    ? 'bg-[#d96b52]/18 text-[#f08c75]'
                    : 'bg-[#d4b483]/18 text-[#d4b483]'
              }`}
            >
              {feedback.text}
            </div>
          )}

          {checkingEngine && (
            <div className="flex items-center gap-2 text-xs text-[#d4b483]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#d4b483] animate-ping" />
              Checking...
            </div>
          )}

          <div className="flex items-center justify-between pt-1">
            <span className="font-mono text-xs text-[#85948b]">
              {activeSet.currentCorrect}/{activeSet.currentIndex}
            </span>
            <button
              type="button"
              disabled={building}
              onClick={() => handleBuildNewSet(setSize)}
              className="flex items-center gap-1.5 rounded-full bg-[#212c26] px-3.5 py-1.5 text-xs font-medium text-[#e8ece6] transition hover:bg-[#2a3730] disabled:opacity-40 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              New Set
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
