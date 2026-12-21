import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { RotateCcw, Timer } from 'lucide-react';
import { ChessBoard } from '../../components/ChessBoard';
import { updateSkillDna } from '../../db/database';
import { formatMove, useNotationStyle } from '../../engine/notation';
import { judgeStandardPuzzleMove } from '../../engine/puzzleJudge';
import { playChessMoveSound, sfx } from '../../engine/soundHaptics';
import { formatRapidClock } from '../../engine/sparringEngine';
import {
  buildStoplightGauntlet,
  scoreStoplightSession,
  type StoplightBoard,
  type StoplightResult,
  type StoplightZone,
} from '../../engine/stoplightBuilder';
import type { CorpusItem, MomentRecord } from '../../types';

interface StoplightDrillProps {
  moments: MomentRecord[];
  userPool: CorpusItem[];
  libraryPool: CorpusItem[];
  targetRating: number;
  onRefreshData: () => Promise<void>;
}

const SHARED_CLOCK_MS = 90_000;
const INCREMENT_MS = 3_000;
const EMPTY_SHAPES: DrawShape[] = [];

const ZONE_META: Record<StoplightZone, { label: string; badge: string }> = {
  GREEN: {
    label: 'Green',
    badge: 'border-[#4c8662]/50 bg-[#4c8662]/20 text-[#88c29d]',
  },
  YELLOW: {
    label: 'Yellow',
    badge: 'border-[#c8a15a]/50 bg-[#c8a15a]/20 text-[#dfbe7a]',
  },
  RED: {
    label: 'Red',
    badge: 'border-[#a6342f]/55 bg-[#a6342f]/20 text-[#e58982]',
  },
};

export const StoplightDrill: React.FC<StoplightDrillProps> = ({
  moments,
  userPool,
  libraryPool,
  targetRating,
  onRefreshData,
}) => {
  const notationStyle = useNotationStyle();
  const [boards, setBoards] = useState<StoplightBoard[]>([]);
  const [boardIdx, setBoardIdx] = useState(0);
  const [fen, setFen] = useState<string>(new Chess().fen());
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [activePv, setActivePv] = useState<string[]>([]);
  const [pvStep, setPvStep] = useState(0);
  const [pliesProved, setPliesProved] = useState(0);
  const [strikes, setStrikes] = useState(0);
  const [clockMs, setClockMs] = useState(SHARED_CLOCK_MS);
  const [clockRunning, setClockRunning] = useState(false);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const [results, setResults] = useState<StoplightResult[]>([]);
  const [done, setDone] = useState(false);
  const [toast, setToast] = useState<{ type: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const [snapVersion, setSnapVersion] = useState(0);

  const boardStartMsRef = useRef<number>(SHARED_CLOCK_MS);
  const boardOpenedAtRef = useRef<number>(performance.now());
  const lastFrameRef = useRef<number | null>(null);
  const lastTickRef = useRef<number | null>(null);
  const finishedRef = useRef(false);

  const loadBoardState = (board: StoplightBoard, currentClock: number) => {
    setFen(board.fen);
    setLastMove(undefined);
    setActivePv(board.pvUci);
    setPvStep(0);
    setPliesProved(0);
    setStrikes(0);
    setSnapVersion((v) => v + 1);
    boardStartMsRef.current = currentClock;
    boardOpenedAtRef.current = performance.now();
  };

  const computeCurrentThinkSec = (clockSnapshot: number): number => {
    const rawSec = clockRunning
      ? (boardStartMsRef.current - clockSnapshot) / 1000
      : (performance.now() - boardOpenedAtRef.current) / 1000;
    return Math.max(0.2, Math.round(rawSec * 10) / 10);
  };

  const startNewGauntlet = () => {
    sfx.play('toggle');
    const nextBoards = buildStoplightGauntlet({
      moments,
      userPool,
      libraryPool,
      targetRating,
    });
    finishedRef.current = false;
    lastTickRef.current = null;
    lastFrameRef.current = null;
    setBoards(nextBoards);
    setBoardIdx(0);
    setResults([]);
    setDone(false);
    setClockMs(SHARED_CLOCK_MS);
    setClockRunning(false);
    setCheckingEngine(false);
    setToast(null);
    if (nextBoards[0]) {
      loadBoardState(nextBoards[0], SHARED_CLOCK_MS);
    }
  };

  useEffect(() => {
    if (boards.length === 0 && libraryPool.length > 0) {
      startNewGauntlet();
    }
  }, [libraryPool.length]);

  const finishGauntlet = async (finalResults: StoplightResult[]) => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    setClockRunning(false);
    setDone(true);
    setResults(finalResults);
    const card = scoreStoplightSession(finalResults);
    await updateSkillDna(
      'blunderRadar',
      card.clockIq >= 80 && card.accuracyPct >= 75 ? 20 : card.accuracyPct >= 50 ? 6 : -10,
      card.accuracyPct >= 60
    );
    await onRefreshData();
  };

  // Single shared clock — strictly pauses while checkingEngine
  useEffect(() => {
    if (!clockRunning || checkingEngine || done || boards.length === 0) {
      lastFrameRef.current = null;
      return;
    }
    lastFrameRef.current = performance.now();
    const id = window.setInterval(() => {
      const now = performance.now();
      const prev = lastFrameRef.current ?? now;
      lastFrameRef.current = now;
      const elapsed = now - prev;
      setClockMs((ms) => Math.max(0, ms - elapsed));
    }, 100);
    return () => window.clearInterval(id);
  }, [clockRunning, checkingEngine, done, boards.length]);

  useEffect(() => {
    if (done || !clockRunning || checkingEngine) return;
    if (clockMs > 0 && clockMs < 10_000) {
      const sec = Math.ceil(clockMs / 1000);
      if (lastTickRef.current !== sec) {
        lastTickRef.current = sec;
        sfx.play('tick');
      }
    }
    if (clockMs === 0 && !finishedRef.current) {
      sfx.play('wrong');
      const remaining = boards.slice(results.length).map((b) => ({
        boardId: b.id,
        zone: b.zone,
        solved: false,
        thinkSec: 0,
        title: b.title,
      }));
      finishGauntlet([...results, ...remaining]);
    }
  }, [clockMs, done, clockRunning, checkingEngine]);

  const advanceBoard = async (updatedResults: StoplightResult[], nextClock: number) => {
    setResults(updatedResults);
    const nextIdx = boardIdx + 1;
    if (nextIdx >= boards.length) {
      await finishGauntlet(updatedResults);
      return;
    }
    setBoardIdx(nextIdx);
    loadBoardState(boards[nextIdx], nextClock);
  };

  const current = boards[boardIdx];

  const handleMove = async (from: string, to: string, promotion?: string) => {
    if (!current || done || checkingEngine || finishedRef.current) {
      setSnapVersion((v) => v + 1);
      return;
    }
    setClockRunning(true);
    setCheckingEngine(true);

    const targetUserPlies = current.zone === 'RED' ? Math.min(2, Math.max(1, Math.ceil(current.pvUci.length / 2))) : 1;
    try {
      const res = await judgeStandardPuzzleMove({
        fen,
        from,
        to,
        promotion,
        sideToPlay: current.orientation,
        activePv,
        pvStep,
        pliesProved,
        targetUserPlies,
        toleranceWinPct: current.isQuiet ? 6.0 : 3.0,
        startFen: current.fen,
        isQuiet: current.isQuiet,
        canNudge: false,
      });

      if (res.outcome === 'illegal') {
        setSnapVersion((v) => v + 1);
        return;
      }

      if (res.outcome === 'wrong' || res.outcome === 'playable') {
        sfx.play('wrong');
        setSnapVersion((v) => v + 1);
        const maxStrikes = current.zone === 'RED' ? 2 : 1;
        const nextStrikes = strikes + 1;
        setStrikes(nextStrikes);
        if (nextStrikes >= maxStrikes) {
          const thinkSec = computeCurrentThinkSec(clockMs);
          setToast({ type: 'err', text: `Missed (${formatMove(res.move, { style: notationStyle })}) — next board` });
          await advanceBoard(
            [...results, { boardId: current.id, zone: current.zone, solved: false, thinkSec, title: current.title }],
            clockMs
          );
        } else {
          setToast({ type: 'err', text: `${formatMove(res.move, { style: notationStyle })} — 1 try left` });
        }
        return;
      }

      playChessMoveSound(res.move, res.inCheck);
      setFen(res.nextFen);
      setLastMove(res.oppLastMove ?? res.lastMove);

      if (res.outcome === 'solved') {
        sfx.play('solve');
        const thinkSec = computeCurrentThinkSec(clockMs);
        const nextClock = clockMs + INCREMENT_MS;
        setClockMs(nextClock);
        setToast({ type: 'ok', text: `Nice (+3s) · ${thinkSec.toFixed(1)}s` });
        await advanceBoard(
          [...results, { boardId: current.id, zone: current.zone, solved: true, thinkSec, title: current.title }],
          nextClock
        );
        return;
      }

      setPliesProved(res.nextPliesProved);
      setActivePv(res.nextActivePv);
      setPvStep(res.nextPvStep);
      setToast({ type: 'info', text: 'Keep going...' });
    } finally {
      setCheckingEngine(false);
    }
  };

  const scorecard = useMemo(() => scoreStoplightSession(results), [results]);

  if (boards.length === 0) {
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-2 w-2 rounded-full bg-[#c8a15a] animate-ping" />
      </div>
    );
  }

  if (done) {
    return (
      <div className="salon-card space-y-5 rounded-sm p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#c8a15a]/15 pb-3">
          <div>
            <h3 className="font-serif text-2xl font-semibold text-[#f4ead8]">
              Stoplight Scorecard
            </h3>
            <p className="mt-1 text-xs text-[#b7a690]">{scorecard.summary}</p>
          </div>
          <button
            type="button"
            onClick={startNewGauntlet}
            className="flex items-center gap-1.5 rounded-sm bg-[#c8a15a] px-4 py-2 text-xs font-semibold text-[#140f0b] transition hover:bg-[#d9b672] cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            New Gauntlet
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <div className="salon-inset rounded-sm p-3">
            <div className="text-[10px] text-[#8a7a67]">Accuracy</div>
            <div className="mt-0.5 font-mono text-xl font-semibold text-[#f4ead8]">
              {scorecard.accuracyPct}%
            </div>
          </div>
          <div className="salon-inset rounded-sm p-3">
            <div className="text-[10px] text-[#8a7a67]">Clock IQ</div>
            <div className="mt-0.5 font-mono text-xl font-semibold text-[#dfbe7a]">
              {scorecard.clockIq}
            </div>
          </div>
          <div className="salon-inset rounded-sm p-3">
            <div className="text-[10px] text-[#88c29d]">Avg Green</div>
            <div className="mt-0.5 font-mono text-lg font-semibold text-[#88c29d]">
              {scorecard.avgGreenSec}s
            </div>
          </div>
          <div className="salon-inset rounded-sm p-3">
            <div className="text-[10px] text-[#dfbe7a]">Avg Yellow</div>
            <div className="mt-0.5 font-mono text-lg font-semibold text-[#dfbe7a]">
              {scorecard.avgYellowSec}s
            </div>
          </div>
          <div className="salon-inset rounded-sm p-3">
            <div className="text-[10px] text-[#e58982]">Avg Red</div>
            <div className="mt-0.5 font-mono text-lg font-semibold text-[#e58982]">
              {scorecard.avgRedSec}s
            </div>
          </div>
        </div>

        <div className="space-y-1.5">
          {results.map((r, i) => (
            <div
              key={`${r.boardId}-${i}`}
              className="flex items-center justify-between gap-2 rounded-xs border border-[#c8a15a]/12 bg-[#140f0b]/60 px-3 py-2 text-xs"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="font-mono text-[#756756]">#{i + 1}</span>
                <span className={`shrink-0 rounded-xs border px-2 py-0.5 text-[10px] font-medium ${ZONE_META[r.zone].badge}`}>
                  {ZONE_META[r.zone].label}
                </span>
                <span className="truncate text-[#d4c4ac]">{r.title}</span>
              </div>
              <div className="flex shrink-0 items-center gap-3 font-mono text-[11px]">
                <span className="text-[#9e8f7b]">{r.thinkSec.toFixed(1)}s</span>
                <span className={r.solved ? 'text-[#88c29d]' : 'text-[#e58982]'}>
                  {r.solved ? 'HIT' : 'MISS'}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  const lowTime = clockMs < 10_000;

  return (
    <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
      <div className="flex flex-col items-center">
        <ChessBoard
          fen={fen}
          orientation={current.orientation}
          mode={checkingEngine ? 'viewOnly' : 'play'}
          interactiveColor={current.orientation}
          lastMove={lastMove}
          shapes={EMPTY_SHAPES}
          onMove={handleMove}
          boardSyncKey={snapVersion}
          sizeClass="w-full max-w-[540px]"
        />
      </div>

      <div className="salon-card space-y-4 rounded-sm p-5">
        <div className="flex items-center justify-between gap-2 border-b border-[#c8a15a]/12 pb-3">
          <div>
            <div className="flex items-center gap-2">
              <Timer className="h-4 w-4 text-[#c8a15a]" />
              <span className="font-serif text-xl font-semibold text-[#f4ead8]">
                Board {boardIdx + 1} / {boards.length}
              </span>
            </div>
            <div className="mt-1 text-xs text-[#9e8f7b]">
              Unlabeled — decide fast if it&apos;s routine, quiet, or critical.
            </div>
          </div>

          <span
            className={`shrink-0 rounded-sm border px-3 py-1 font-mono text-sm font-semibold ${
              lowTime
                ? 'border-[#a6342f]/60 bg-[#a6342f]/20 text-[#e58982]'
                : 'border-[#c8a15a]/30 bg-[#1b1511] text-[#dfbe7a]'
            }`}
          >
            {formatRapidClock(clockMs)}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {boards.map((b, i) => (
            <span
              key={b.id}
              className={`h-1.5 flex-1 rounded-xs transition ${
                i < results.length
                  ? results[i].solved
                    ? 'bg-[#69a37e]'
                    : 'bg-[#a6342f]'
                  : i === boardIdx
                    ? 'bg-[#c8a15a]'
                    : 'bg-[#2b2119]'
              }`}
            />
          ))}
        </div>

        <div className="text-xs text-[#8a7a67]">
          {current.orientation === 'w' ? 'White to move' : 'Black to move'} · +3s on each solve
        </div>

        {toast && (
          <div
            className={`rounded-sm border px-3.5 py-2 text-xs ${
              toast.type === 'ok'
                ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                : toast.type === 'err'
                  ? 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]'
                  : 'border-[#c8a15a]/30 bg-[#c8a15a]/10 text-[#dfbe7a]'
            }`}
          >
            {toast.text}
          </div>
        )}

        {checkingEngine && (
          <div className="flex items-center gap-2 text-xs text-[#dfbe7a]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#c8a15a] animate-ping" />
            Checking (clock paused)...
          </div>
        )}

        <div className="pt-2">
          <button
            type="button"
            onClick={startNewGauntlet}
            className="flex items-center gap-1.5 rounded-sm border border-[#c8a15a]/25 bg-[#140f0b] px-3 py-1.5 text-xs font-medium text-[#d4c4ac] transition hover:border-[#c8a15a]/55 hover:text-[#f4ead8] cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Restart Gauntlet
          </button>
        </div>
      </div>
    </div>
  );
};
