import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Move } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { RotateCcw, Swords } from 'lucide-react';
import { ChessBoard } from '../../components/ChessBoard';
import { SwipeNextPill } from '../../components/GestureControls';
import { CORE_ENDGAMES } from '../../data/coreEndgames';
import { db, updateSkillDna } from '../../db/database';
import { normalizeEloForMaia } from '../../engine/maiaAdapter';
import { maiaEngine } from '../../engine/maiaEngine';
import { applyUciMove, oppositeColor } from '../../engine/physics';
import { playChessMoveSound, sfx } from '../../engine/soundHaptics';
import {
  evaluateSparringState,
  formatRapidClock,
  pickSparringOpponentElo,
} from '../../engine/sparringEngine';
import { scoreCpForColor, stockfish, winProbForColor } from '../../engine/stockfish';
import { useSwipe } from '../../hooks/useGestures';
import type { GameRecord, SparringPositionRecord } from '../../types';

interface ConversionDrillProps {
  sparringPositions: SparringPositionRecord[];
  userElo?: number | null;
  eloSource?: GameRecord['source'] | null;
  onRefreshData: () => Promise<void>;
}

const EMPTY_SHAPES: DrawShape[] = [];
type ConvertSource = 'my_games' | 'endgames';

export const ConversionDrill: React.FC<ConversionDrillProps> = ({
  sparringPositions,
  userElo,
  eloSource,
  onRefreshData,
}) => {
  const [source, setSource] = useState<ConvertSource>(() =>
    sparringPositions.length > 0 ? 'my_games' : 'endgames'
  );
  const [index, setIndex] = useState(0);
  const [maiaReady, setMaiaReady] = useState(() => maiaEngine.isReady());
  const [opponentMode, setOpponentMode] = useState<'maia' | 'stockfish'>(() =>
    maiaEngine.isReady() ? 'maia' : 'stockfish'
  );

  useEffect(() => {
    return maiaEngine.onStatusChange((st) => {
      const ready = st.enabled && st.state === 'ready';
      setMaiaReady(ready);
      if (!ready) setOpponentMode('stockfish');
    });
  }, []);

  const list = useMemo(
    () => (source === 'my_games' && sparringPositions.length > 0 ? sparringPositions : CORE_ENDGAMES),
    [source, sparringPositions]
  );
  const effectiveSource: ConvertSource =
    source === 'my_games' && sparringPositions.length > 0 ? 'my_games' : 'endgames';

  const current = list[index % Math.max(1, list.length)];

  const [fen, setFen] = useState<string>(current.fen);
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [clockMs, setClockMs] = useState(current.initialClockSec * 1000);
  const [clockRunning, setClockRunning] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [userMovesPlayed, setUserMovesPlayed] = useState(0);
  const [status, setStatus] = useState<'playing' | 'won' | 'lost'>('playing');
  const [resultMsg, setResultMsg] = useState<string | null>(null);
  const [snapVersion, setSnapVersion] = useState(0);
  const [opponentElo, setOpponentElo] = useState(() =>
    pickSparringOpponentElo(current.targetElo ?? userElo, current.goal)
  );

  const domCountRef = useRef(0);
  const finishedRef = useRef(false);
  const lastTickRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number | null>(null);
  const activeIdRef = useRef(current.id);
  const abortRef = useRef<AbortController | null>(null);

  const resetToPosition = (rec: SparringPositionRecord) => {
    abortRef.current?.abort();
    abortRef.current = null;
    activeIdRef.current = rec.id;
    finishedRef.current = false;
    domCountRef.current = 0;
    lastTickRef.current = null;
    lastFrameRef.current = null;
    setFen(rec.fen);
    setLastMove(undefined);
    setClockMs(rec.initialClockSec * 1000);
    setClockRunning(false);
    setThinking(false);
    setUserMovesPlayed(0);
    setStatus('playing');
    setResultMsg(null);
    setSnapVersion((v) => v + 1);
    setOpponentElo(pickSparringOpponentElo(rec.targetElo ?? userElo, rec.goal));
  };

  useEffect(() => {
    resetToPosition(current);
    return () => {
      abortRef.current?.abort();
    };
  }, [current.id]);

  // Live rapid clock — strictly paused while thinking/evaluating engine
  useEffect(() => {
    if (!clockRunning || thinking || status !== 'playing') {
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
  }, [clockRunning, thinking, status]);

  // Audio ticks & hard flag outside state updater
  useEffect(() => {
    if (status !== 'playing' || !clockRunning || thinking) return;
    if (clockMs > 0 && clockMs < 10_000) {
      const sec = Math.ceil(clockMs / 1000);
      if (lastTickRef.current !== sec) {
        lastTickRef.current = sec;
        sfx.play('tick');
      }
    }
    if (clockMs === 0 && !finishedRef.current) {
      finishRound('lost', 'Flagged — out of time!');
    }
  }, [clockMs, status, clockRunning, thinking]);

  const finishRound = async (outcome: 'won' | 'lost', message: string) => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    setClockRunning(false);
    setStatus(outcome);
    setResultMsg(message);
    sfx.play(outcome === 'won' ? 'solve' : 'wrong');

    if (current.kind !== 'CORE_ENDGAME' && typeof db.sparringPositions?.update === 'function') {
      await db.sparringPositions
        .update(current.id, {
          attempts: current.attempts + 1,
          solvedCount: current.solvedCount + (outcome === 'won' ? 1 : 0),
          lastPlayedAt: Date.now(),
        })
        .catch(() => undefined);
    }

    const dnaKey = current.goal === 'hold' ? 'steelmanSurvival' : 'quietAttack';
    await updateSkillDna(dnaKey, outcome === 'won' ? 22 : -10, outcome === 'won');
    await onRefreshData();
  };

  const handleUserMove = async (from: string, to: string, promotion?: string) => {
    if (status !== 'playing' || thinking || finishedRef.current) {
      setSnapVersion((v) => v + 1);
      return;
    }

    const chess = new Chess(fen);
    if (chess.turn() !== current.userColor) {
      setSnapVersion((v) => v + 1);
      return;
    }

    let mv: Move | null = null;
    try {
      mv = chess.move(promotion ? { from, to, promotion } : { from, to });
    } catch {
      mv = null;
    }
    if (!mv) {
      setSnapVersion((v) => v + 1);
      return;
    }

    const nextMoves = userMovesPlayed + 1;
    const fenAfterUser = chess.fen();
    playChessMoveSound(mv, chess.inCheck());
    setFen(fenAfterUser);
    setLastMove([from as Key, to as Key]);
    setUserMovesPlayed(nextMoves);

    // Start clock on first move & add increment immediately on every legal user move
    setClockRunning(true);
    setClockMs((ms) => ms + current.incrementSec * 1000);

    // Check immediate terminal state before waking engine
    if (chess.isGameOver()) {
      const term = evaluateSparringState({
        fen: fenAfterUser,
        userColor: current.userColor,
        goal: current.goal,
        userMovesPlayed: nextMoves,
        winProbUser: 50,
        scoreCpUser: 0,
        mateUser: null,
        consecutiveDominant: domCountRef.current,
      });
      if (term.status !== 'playing') {
        await finishRound(term.status, term.reason ?? 'Finished');
        return;
      }
    }

    const runId = activeIdRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setThinking(true);

    try {
      // 1. Evaluate user's move (silent — no live eval bar shown!)
      const evalRes = await stockfish.analyze(fenAfterUser, {
        depth: 9,
        multiPv: 1,
        movetime: 90,
        signal: controller.signal,
      });
      if (activeIdRef.current !== runId || finishedRef.current) return;

      const line = evalRes.lines[0];
      const turnAfterUser = oppositeColor(current.userColor);
      const winProbUser = line ? winProbForColor(line, turnAfterUser, current.userColor) : 50;
      const scoreCpUser = line ? scoreCpForColor(line, turnAfterUser, current.userColor) : 0;
      const mateUser =
        line && line.mate !== null
          ? turnAfterUser === current.userColor
            ? line.mate
            : -line.mate
          : null;

      const state = evaluateSparringState({
        fen: fenAfterUser,
        userColor: current.userColor,
        goal: current.goal,
        userMovesPlayed: nextMoves,
        winProbUser,
        scoreCpUser,
        mateUser,
        consecutiveDominant: domCountRef.current,
      });
      domCountRef.current = state.nextConsecutiveDominant;

      if (state.status !== 'playing') {
        await finishRound(state.status, state.reason ?? 'Finished');
        return;
      }

      // 2. Fetch opponent reply (Maia-2 human brain if selected & ready, else Stockfish sparring Elo)
      let replyUci: string | null = null;
      if (opponentMode === 'maia' && maiaEngine.isReady()) {
        const normElo = normalizeEloForMaia(opponentElo, eloSource);
        replyUci = await maiaEngine.pickHumanMove(fenAfterUser, normElo);
      }
      if (!replyUci) {
        replyUci = await stockfish.getSparringMove(fenAfterUser, {
          targetElo: opponentElo,
          movetime: 240,
          signal: controller.signal,
        });
      }
      if (activeIdRef.current !== runId || finishedRef.current) return;

      const replyMv = replyUci ? applyUciMove(chess, replyUci) : null;
      if (!replyMv) {
        await finishRound('won', 'No legal defense remaining.');
        return;
      }

      const fenAfterReply = chess.fen();
      playChessMoveSound(replyMv, chess.inCheck());
      setFen(fenAfterReply);
      setLastMove([replyUci.slice(0, 2) as Key, replyUci.slice(2, 4) as Key]);

      if (chess.isGameOver()) {
        const afterTerm = evaluateSparringState({
          fen: fenAfterReply,
          userColor: current.userColor,
          goal: current.goal,
          userMovesPlayed: nextMoves,
          winProbUser,
          scoreCpUser,
          mateUser,
          consecutiveDominant: domCountRef.current,
        });
        if (afterTerm.status !== 'playing') {
          await finishRound(afterTerm.status, afterTerm.reason ?? 'Finished');
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      // Engine hiccup: never flag the user — clock stayed paused throughout
    } finally {
      if (activeIdRef.current === runId) {
        setThinking(false);
        abortRef.current = null;
      }
    }
  };

  const handleNext = () => {
    sfx.play('toggle');
    setIndex((i) => i + 1);
  };

  const cardSwipe = useSwipe({
    onSwipeLeft: status !== 'playing' ? handleNext : undefined,
    disabled: status === 'playing',
  });

  const lowTime = clockMs < 10_000;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#16110d] p-0.5 text-[11px]">
          <button
            type="button"
            disabled={sparringPositions.length === 0}
            onClick={() => {
              if (effectiveSource === 'my_games') return;
              sfx.play('toggle');
              setSource('my_games');
              setIndex(0);
            }}
            className={`rounded-xs px-2.5 py-1 font-medium transition cursor-pointer disabled:opacity-40 ${
              effectiveSource === 'my_games'
                ? 'bg-[#2a2018] text-[#dfbe7a]'
                : 'text-[#8a7a67] hover:text-[#dfd2bc]'
            }`}
          >
            My Blown Wins ({sparringPositions.length})
          </button>
          <button
            type="button"
            onClick={() => {
              if (effectiveSource === 'endgames') return;
              sfx.play('toggle');
              setSource('endgames');
              setIndex(0);
            }}
            className={`rounded-xs px-2.5 py-1 font-medium transition cursor-pointer ${
              effectiveSource === 'endgames'
                ? 'bg-[#2a2018] text-[#dfbe7a]'
                : 'text-[#8a7a67] hover:text-[#dfd2bc]'
            }`}
          >
            Core Endgames ({CORE_ENDGAMES.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {maiaReady && (
            <div className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#16110d] p-0.5 text-[10px]">
              <button
                type="button"
                onClick={() => {
                  if (opponentMode !== 'stockfish') sfx.play('toggle');
                  setOpponentMode('stockfish');
                }}
                className={`rounded-xs px-2 py-0.5 font-medium transition cursor-pointer ${
                  opponentMode === 'stockfish'
                    ? 'bg-[#2a2018] text-[#dfbe7a]'
                    : 'text-[#8a7a67] hover:text-[#dfd2bc]'
                }`}
              >
                Stockfish
              </button>
              <button
                type="button"
                onClick={() => {
                  if (opponentMode !== 'maia') sfx.play('toggle');
                  setOpponentMode('maia');
                }}
                className={`rounded-xs px-2 py-0.5 font-medium transition cursor-pointer ${
                  opponentMode === 'maia'
                    ? 'bg-[#2a2018] text-[#88c29d]'
                    : 'text-[#8a7a67] hover:text-[#dfd2bc]'
                }`}
              >
                Human (Maia)
              </button>
            </div>
          )}
          <span className="text-[11px] text-[#8a7a67]">
            vs ~{opponentElo} · +{current.incrementSec}s
          </span>
          <span
            className={`rounded-sm border px-3 py-0.5 font-mono text-xs font-semibold ${
              lowTime
                ? 'border-[#a6342f]/60 bg-[#a6342f]/20 text-[#e58982]'
                : 'border-[#c8a15a]/30 bg-[#1b1511] text-[#dfbe7a]'
            }`}
          >
            {formatRapidClock(clockMs)}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
        <div className="flex flex-col items-center">
          <ChessBoard
            fen={fen}
            orientation={current.userColor}
            mode={status === 'playing' && !thinking ? 'play' : 'viewOnly'}
            interactiveColor={current.userColor}
            lastMove={lastMove}
            shapes={EMPTY_SHAPES}
            onMove={handleUserMove}
            boardSyncKey={snapVersion}
            sizeClass="w-full max-w-[540px]"
          />
        </div>

        <div
          {...cardSwipe.bind}
          className="salon-card swipe-surface flex flex-col justify-between gap-5 rounded-sm p-5 transition-transform duration-75"
          style={{
            transform: cardSwipe.dragX < 0 ? `translateX(${cardSwipe.dragX * 0.25}px)` : undefined,
          }}
        >
          <div className="space-y-4">
            <div className="flex items-baseline justify-between gap-2 border-b border-[#c8a15a]/12 pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <Swords className="h-4 w-4 text-[#c8a15a]" />
                  <span className="font-serif text-xl font-semibold text-[#f4ead8]">
                    {current.title}
                  </span>
                </div>
                <div className="mt-1 text-xs text-[#9e8f7b]">{current.subtitle}</div>
              </div>
              <span
                className={`shrink-0 rounded-xs border px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide ${
                  current.goal === 'win'
                    ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                    : 'border-[#c8a15a]/45 bg-[#c8a15a]/15 text-[#dfbe7a]'
                }`}
              >
                {current.goal === 'win' ? 'Win it' : 'Hold 10 moves'}
              </span>
            </div>

            <div className="flex items-center justify-between text-xs text-[#8a7a67]">
              <span>
                {current.userColor === 'w' ? 'White' : 'Black'} · Move {userMovesPlayed}
                {current.goal === 'hold' ? '/10' : ''}
              </span>
              <span>
                {index % list.length + 1} / {list.length}
              </span>
            </div>

            {!clockRunning && status === 'playing' && (
              <div className="rounded-sm border border-[#c8a15a]/25 bg-[#140f0b]/60 px-3.5 py-2 text-xs text-[#b7a690]">
                Clock starts on your first move · pauses while engine replies.
              </div>
            )}

            {thinking && (
              <div className="flex items-center gap-2 text-xs text-[#dfbe7a]">
                <span className="h-1.5 w-1.5 rounded-full bg-[#c8a15a] animate-ping" />
                Opponent thinking (clock paused)...
              </div>
            )}

            {resultMsg && (
              <div
                className={`rounded-sm border px-3.5 py-2.5 text-xs font-medium ${
                  status === 'won'
                    ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                    : 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]'
                }`}
              >
                {resultMsg} · {userMovesPlayed} moves · {formatRapidClock(clockMs)} left
              </div>
            )}

            <div className="flex items-center justify-between pt-1">
              <button
                type="button"
                onClick={() => {
                  sfx.play('toggle');
                  resetToPosition(current);
                }}
                className="flex items-center gap-1.5 rounded-sm border border-[#c8a15a]/25 bg-[#140f0b] px-3 py-1.5 text-xs font-medium text-[#d4c4ac] transition hover:border-[#c8a15a]/55 hover:text-[#f4ead8] cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Retry
              </button>

              <button
                type="button"
                onClick={handleNext}
                className="rounded-sm border border-[#c8a15a]/25 bg-[#1b1511] px-3 py-1.5 text-xs font-medium text-[#dfbe7a] transition hover:border-[#c8a15a]/55 cursor-pointer"
              >
                Skip / Next
              </button>
            </div>
          </div>

          {status !== 'playing' && <SwipeNextPill onNext={handleNext} />}
        </div>
      </div>
    </div>
  );
};
