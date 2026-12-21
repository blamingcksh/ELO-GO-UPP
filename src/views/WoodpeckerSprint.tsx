import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Flame, RotateCcw } from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../components/ChessBoard';
import { loadLazyPuzzlePool } from '../data/puzzlePool';
import { CORE_CORPUS } from '../data/tacticsCorpus';
import { db, updateSkillDna } from '../db/database';
import { formatMove, useNotationStyle } from '../engine/notation';
import { judgeStandardPuzzleMove } from '../engine/puzzleJudge';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';
import {
  advanceWoodpeckerProgress,
  buildWoodpeckerSet,
  computeCycleTargetSec,
  prepareCycleBoard,
} from '../engine/woodpecker';
import type { Color, MomentRecord, WoodpeckerCycleStat, WoodpeckerSetRecord } from '../types';

interface WoodpeckerSprintProps {
  moments: MomentRecord[];
  woodpeckerSets: WoodpeckerSetRecord[];
  targetRating: number;
  onRefreshData: () => Promise<void>;
}

const EMPTY_SHAPES: DrawShape[] = [];
const MAX_STRIKES = 2;

export const WoodpeckerSprint: React.FC<WoodpeckerSprintProps> = ({
  moments,
  woodpeckerSets,
  targetRating,
  onRefreshData,
}) => {
  const notationStyle = useNotationStyle();
  const activeSet = woodpeckerSets[0] ?? null;

  const [setSize, setSetSize] = useState<16 | 24 | 32>(24);
  const [building, setBuilding] = useState(false);
  const [cycleToast, setCycleToast] = useState<WoodpeckerCycleStat | null>(null);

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
  const boardKey = activeSet && currentItem ? `${activeSet.id}|${activeSet.currentCycle}|${activeSet.currentIndex}|${currentItem.id}` : '';

  useEffect(() => {
    if (!prepared) return;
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
      });
      await db.woodpeckerSets.clear();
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
    await updateSkillDna('isomorphicTransfer', solved ? 12 : -6, solved);
    if (cycleCompleted) {
      setCycleToast(cycleCompleted);
    }
    await onRefreshData();
  };

  const handleMove = async (from: string, to: string, promotion?: string) => {
    if (!prepared || !activeSet || checkingEngine) {
      setSnapVersion((v) => v + 1);
      return;
    }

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
      });

      if (res.outcome === 'illegal') {
        setSnapVersion((v) => v + 1);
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
    } finally {
      setCheckingEngine(false);
    }
  };

  if (!activeSet || !prepared || !currentItem) {
    return (
      <div className="salon-card mx-auto max-w-lg space-y-5 rounded-sm p-6 text-center">
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-sm border border-[#c8a15a]/30 bg-[#c8a15a]/12 text-[#dfbe7a]">
          <Flame className="h-5 w-5" />
        </div>
        <div className="space-y-1.5">
          <h3 className="font-serif text-2xl font-semibold text-[#f4ead8]">
            Woodpecker Speed Cycles
          </h3>
          <p className="text-xs leading-relaxed text-[#b7a690]">
            Repeat one compact set of your tactics across 3 compressing cycles (normal → color-flipped → mirrored) to train sub-3s pattern speed.
          </p>
        </div>
        <div className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#120e0b] p-0.5 text-xs">
          {([16, 24, 32] as const).map((sz) => (
            <button
              key={sz}
              type="button"
              onClick={() => {
                sfx.play('toggle');
                setSetSize(sz);
              }}
              className={`rounded-xs px-3 py-1 font-mono font-medium transition cursor-pointer ${
                setSize === sz ? 'bg-[#2a2018] text-[#dfbe7a]' : 'text-[#8a7a67] hover:text-[#dfd2bc]'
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
            className="rounded-sm bg-[#c8a15a] px-5 py-2 text-xs font-semibold text-[#140f0b] transition hover:bg-[#d9b672] disabled:opacity-50 cursor-pointer"
          >
            {building ? 'Building set...' : `Build ${setSize}-Board Set`}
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
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-[#4c8662]/45 bg-[#4c8662]/15 px-4 py-2.5 text-xs text-[#88c29d]">
          <span>
            Cycle {cycleToast.cycle} complete · Median <strong>{cycleToast.medianSec}s</strong> ·{' '}
            <strong>{cycleToast.accuracyPct}%</strong> accuracy
          </span>
          <button
            type="button"
            onClick={() => setCycleToast(null)}
            className="text-[11px] font-medium underline hover:text-[#f4ead8] cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {activeSet.cycleHistory.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="text-[#8a7a67]">Compression:</span>
          {activeSet.cycleHistory.map((h, i) => (
            <span
              key={`${h.cycle}-${h.completedAt}-${i}`}
              className="rounded-xs border border-[#c8a15a]/25 bg-[#140f0b] px-2 py-0.5 font-mono text-[#dfbe7a]"
            >
              C{h.cycle}: {h.medianSec}s ({h.accuracyPct}%)
            </span>
          ))}
        </div>
      )}

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
        <div className="flex flex-col items-center">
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

        <div className="salon-card space-y-4 rounded-sm p-5">
          <div className="flex items-baseline justify-between gap-2 border-b border-[#c8a15a]/12 pb-3">
            <div>
              <div className="font-serif text-xl font-semibold text-[#f4ead8]">
                Cycle {activeSet.currentCycle} / 3
              </div>
              <div className="mt-1 text-xs text-[#9e8f7b]">
                Board {activeSet.currentIndex + 1} of {activeSet.items.length}
                {prepared.transformed === 'COLOR_FLIP'
                  ? ' · Color flipped'
                  : prepared.transformed === 'FILE_MIRROR'
                    ? ' · File mirrored'
                    : ''}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2 font-mono text-xs">
              <span className="rounded-sm border border-[#c8a15a]/25 bg-[#140f0b] px-2 py-0.5 text-[#b7a690]">
                Target ≤ {targetSec}s
              </span>
              <span
                className={`rounded-sm border px-2.5 py-0.5 font-semibold ${
                  overPace
                    ? 'border-[#a6342f]/50 bg-[#a6342f]/20 text-[#e58982]'
                    : 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                }`}
              >
                {elapsedSec.toFixed(1)}s
              </span>
            </div>
          </div>

          <div className="h-[2px] w-full overflow-hidden bg-[#2b2119]">
            <div
              className="h-full bg-[#c8a15a] transition-all"
              style={{
                width: `${Math.round((activeSet.currentIndex / Math.max(1, activeSet.items.length)) * 100)}%`,
              }}
            />
          </div>

          <div className="text-xs text-[#9e8f7b]">
            {orientation === 'w' ? 'White to move' : 'Black to move'} · {MAX_STRIKES - strikes} tries left
          </div>

          {feedback && (
            <div
              className={`rounded-sm border px-3.5 py-2 text-xs ${
                feedback.type === 'ok'
                  ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                  : feedback.type === 'err'
                    ? 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]'
                    : 'border-[#c8a15a]/30 bg-[#c8a15a]/10 text-[#dfbe7a]'
              }`}
            >
              {feedback.text}
            </div>
          )}

          {checkingEngine && (
            <div className="flex items-center gap-2 text-xs text-[#dfbe7a]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#c8a15a] animate-ping" />
              Checking move...
            </div>
          )}

          <div className="flex items-center justify-between pt-2">
            <span className="font-mono text-[11px] text-[#756756]">
              Cycle score: {activeSet.currentCorrect}/{activeSet.currentIndex}
            </span>
            <button
              type="button"
              disabled={building}
              onClick={() => handleBuildNewSet(setSize)}
              className="flex items-center gap-1.5 rounded-sm border border-[#c8a15a]/25 bg-[#140f0b] px-3 py-1.5 text-xs font-medium text-[#d4c4ac] transition hover:border-[#c8a15a]/55 hover:text-[#f4ead8] disabled:opacity-40 cursor-pointer"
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
