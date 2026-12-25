import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { RotateCcw, Timer } from 'lucide-react';
import { ChessBoard } from '../../components/ChessBoard';
import { db } from '../../db/database';
import { recordPillarEvidence } from '../../engine/learnerModel';
import { formatMove, useNotationStyle } from '../../engine/notation';
import { judgeStandardPuzzleMove } from '../../engine/puzzleJudge';
import { playChessMoveSound, sfx } from '../../engine/soundHaptics';
import { formatRapidClock } from '../../engine/sparringEngine';
import { stockfish } from '../../engine/stockfish';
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
  const activeRunIdRef = useRef(0);
  const judgeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      activeRunIdRef.current++;
      judgeAbortRef.current?.abort();
    };
  }, []);

  const loadBoardState = (board: StoplightBoard, currentClock: number) => {
    activeRunIdRef.current++;
    judgeAbortRef.current?.abort();
    judgeAbortRef.current = null;
    setCheckingEngine(false);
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
    const now = Date.now();
    if (db?.trainingSessions && typeof db.trainingSessions.put === 'function') {
      await db.trainingSessions
        .put({
          id: `stoplight-${now}`,
          mode: 'stoplight',
          startedAt: now - Math.max(1, SHARED_CLOCK_MS - clockMs),
          completedAt: now,
          accuracyPct: card.accuracyPct,
          itemsCompleted: finalResults.length,
          clockIq: card.clockIq,
          summary: {
            avgGreenSec: card.avgGreenSec,
            avgYellowSec: card.avgYellowSec,
            avgRedSec: card.avgRedSec,
          },
        })
        .catch(() => undefined);
    }
    await recordPillarEvidence('conversionClock', {
      solved: card.accuracyPct >= 60,
      quality:
        card.clockIq >= 80 && card.accuracyPct >= 75
          ? 'perfect'
          : card.accuracyPct >= 50
            ? 'hard'
            : 'fail',
      source: 'drill',
      legacyDnaKey: 'blunderRadar',
      legacyDelta:
        card.clockIq >= 80 && card.accuracyPct >= 75 ? 20 : card.accuracyPct >= 50 ? 6 : -10,
    });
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

  useEffect(() => {
    if (!current || done) return;
    const controller = new AbortController();
    void stockfish.warmPosition(current.fen, {
      depth: 15,
      multiPv: 4,
      movetime: 1400,
      signal: controller.signal,
    });
    const nextBoard = boards[boardIdx + 1];
    if (nextBoard) {
      void stockfish.warmPosition(nextBoard.fen, {
        depth: 14,
        multiPv: 3,
        movetime: 1200,
        signal: controller.signal,
      });
    }
    return () => {
      controller.abort();
    };
  }, [current?.id, done]);

  const handleMove = async (from: string, to: string, promotion?: string) => {
    if (!current || done || checkingEngine || finishedRef.current) {
      setSnapVersion((v) => v + 1);
      return;
    }
    const runId = ++activeRunIdRef.current;
    judgeAbortRef.current?.abort();
    const controller = new AbortController();
    judgeAbortRef.current = controller;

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
        signal: controller.signal,
      });
      if (runId !== activeRunIdRef.current) return;

      if (res.outcome === 'illegal') {
        setSnapVersion((v) => v + 1);
        return;
      }
      if (res.outcome === 'engine_error') {
        setSnapVersion((v) => v + 1);
        setToast({ type: 'info', text: res.message });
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
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (runId === activeRunIdRef.current) {
        setSnapVersion((v) => v + 1);
        setToast({ type: 'info', text: 'Engine busy — try again' });
      }
    } finally {
      if (runId === activeRunIdRef.current) {
        setCheckingEngine(false);
        judgeAbortRef.current = null;
      }
    }
  };

  const scorecard = useMemo(() => scoreStoplightSession(results), [results]);

  if (boards.length === 0) {
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-2.5 w-2.5 rounded-full bg-[#7fb069] animate-ping" />
      </div>
    );
  }

  if (done) {
    return (
      <div className="kyoto-surface space-y-5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-xl font-semibold text-[#e8ece6]">Stoplight Scorecard</h3>
            <p className="mt-0.5 text-xs text-[#a8b5ac]">{scorecard.summary}</p>
          </div>
          <button
            type="button"
            onClick={startNewGauntlet}
            className="flex items-center gap-1.5 rounded-full bg-[#7fb069] px-4 py-2 text-xs font-semibold text-[#111614] transition hover:brightness-105 cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            New Run
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
          <div className="kyoto-inset p-3">
            <div className="text-[10px] text-[#85948b]">Accuracy</div>
            <div className="mt-0.5 font-mono text-xl font-semibold text-[#e8ece6]">
              {scorecard.accuracyPct}%
            </div>
          </div>
          <div className="kyoto-inset p-3">
            <div className="text-[10px] text-[#85948b]">Clock IQ</div>
            <div className="mt-0.5 font-mono text-xl font-semibold text-[#d4b483]">
              {scorecard.clockIq}
            </div>
          </div>
          <div className="kyoto-inset p-3">
            <div className="text-[10px] text-[#9ad082]">Routine</div>
            <div className="mt-0.5 font-mono text-lg font-semibold text-[#7fb069]">
              {scorecard.avgGreenSec}s
            </div>
          </div>
          <div className="kyoto-inset p-3">
            <div className="text-[10px] text-[#d4b483]">Quiet</div>
            <div className="mt-0.5 font-mono text-lg font-semibold text-[#d4b483]">
              {scorecard.avgYellowSec}s
            </div>
          </div>
          <div className="kyoto-inset p-3">
            <div className="text-[10px] text-[#f08c75]">Critical</div>
            <div className="mt-0.5 font-mono text-lg font-semibold text-[#d96b52]">
              {scorecard.avgRedSec}s
            </div>
          </div>
        </div>

        <div className="space-y-1.5">
          {results.map((r, i) => (
            <div
              key={`${r.boardId}-${i}`}
              className="kyoto-inset flex items-center justify-between gap-2 px-3.5 py-2 text-xs"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="font-mono text-[#85948b]">#{i + 1}</span>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    r.zone === 'GREEN'
                      ? 'bg-[#7fb069]/18 text-[#9ad082]'
                      : r.zone === 'YELLOW'
                        ? 'bg-[#d4b483]/18 text-[#d4b483]'
                        : 'bg-[#d96b52]/18 text-[#f08c75]'
                  }`}
                >
                  {ZONE_META[r.zone].label}
                </span>
                <span className="truncate text-[#e8ece6]">{r.title}</span>
              </div>
              <div className="flex shrink-0 items-center gap-3 font-mono text-[11px]">
                <span className="text-[#a8b5ac]">{r.thinkSec.toFixed(1)}s</span>
                <span className={r.solved ? 'font-semibold text-[#7fb069]' : 'font-semibold text-[#d96b52]'}>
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
    <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
      <div className="flex w-full flex-col items-center">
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

      <div className="kyoto-surface min-w-0 space-y-4 p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Timer className="h-4 w-4 text-[#7fb069]" />
            <span className="text-lg font-semibold text-[#e8ece6]">
              {boardIdx + 1} / {boards.length}
            </span>
            <span className="rounded-full bg-[#212c26] px-2 py-0.5 font-mono text-[10px] text-[#d4b483]">
              +3s
            </span>
          </div>

          <span
            className={`shrink-0 rounded-full px-3 py-1 font-mono text-sm font-semibold ${
              lowTime
                ? 'bg-[#d96b52]/20 text-[#f08c75]'
                : 'bg-[#111614] text-[#d4b483]'
            }`}
          >
            {formatRapidClock(clockMs)}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {boards.map((b, i) => (
            <span
              key={b.id}
              className={`h-2 flex-1 rounded-full transition ${
                i < results.length
                  ? results[i].solved
                    ? 'bg-[#7fb069]'
                    : 'bg-[#d96b52]'
                  : i === boardIdx
                    ? 'bg-[#d4b483]'
                    : 'bg-[#212c26]'
              }`}
            />
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#a8b5ac]">
          <span>{current.orientation === 'w' ? 'White' : 'Black'}</span>
          <div className="flex items-center gap-2 text-[11px]">
            <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[#7fb069]" />Routine</span>
            <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[#d4b483]" />Quiet</span>
            <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[#d96b52]" />Critical</span>
          </div>
        </div>

        {toast && (
          <div
            className={`rounded-xl px-3.5 py-2 text-xs font-medium ${
              toast.type === 'ok'
                ? 'bg-[#7fb069]/18 text-[#9ad082]'
                : toast.type === 'err'
                  ? 'bg-[#d96b52]/18 text-[#f08c75]'
                  : 'bg-[#d4b483]/18 text-[#d4b483]'
            }`}
          >
            {toast.text}
          </div>
        )}

        {checkingEngine && (
          <div className="flex items-center gap-2 text-xs text-[#d4b483]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#d4b483] animate-ping" />
            Checking...
          </div>
        )}

        <div className="pt-1">
          <button
            type="button"
            onClick={startNewGauntlet}
            className="flex items-center gap-1.5 rounded-full bg-[#212c26] px-4 py-1.5 text-xs font-medium text-[#e8ece6] transition hover:bg-[#2a3730] cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Restart
          </button>
        </div>
      </div>
    </div>
  );
};
