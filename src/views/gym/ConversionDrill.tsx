import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Move } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { RotateCcw, Swords } from 'lucide-react';
import { createEmptyCard, Rating } from 'ts-fsrs';
import { ChessBoard } from '../../components/ChessBoard';
import {
  closestSfPreset,
  EngineOpponentControl,
} from '../../components/EngineOpponentControl';
import { SwipeNextPill } from '../../components/GestureControls';
import { CORE_ENDGAMES } from '../../data/coreEndgames';
import { db } from '../../db/database';
import { recordPillarEvidence } from '../../engine/learnerModel';
import { normalizeEloForMaia } from '../../engine/maiaAdapter';
import { maiaEngine } from '../../engine/maiaEngine';
import { applyUciMove, oppositeColor } from '../../engine/physics';
import { playChessMoveSound, sfx } from '../../engine/soundHaptics';
import {
  evaluateSparringState,
  formatRapidClock,
  pickSparringOpponentElo,
} from '../../engine/sparringEngine';
import {
  getCardRetrievability,
  isLeechCard,
  recordReviewLog,
  scheduleCard,
} from '../../engine/srsCore';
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

  const list = useMemo(() => {
    const raw =
      source === 'my_games' && sparringPositions.length > 0 ? sparringPositions : CORE_ENDGAMES;
    if (source !== 'my_games' || sparringPositions.length === 0) return raw;
    const now = Date.now();
    return [...raw].sort((a, b) => {
      const dueA = a.due ?? 0;
      const dueB = b.due ?? 0;
      const aIsDue = dueA <= now;
      const bIsDue = dueB <= now;
      if (aIsDue !== bIsDue) return aIsDue ? -1 : 1;
      const rA = getCardRetrievability('conversion_sparring', a.card, now);
      const rB = getCardRetrievability('conversion_sparring', b.card, now);
      if (Math.abs(rA - rB) > 0.01) return rA - rB;
      return dueA - dueB;
    });
  }, [source, sparringPositions]);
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
  const defaultOppElo = pickSparringOpponentElo(current.targetElo ?? userElo, current.goal);
  const [maiaElo, setMaiaElo] = useState(() =>
    Math.min(1900, Math.max(1100, Math.round(normalizeEloForMaia(defaultOppElo, eloSource) / 100) * 100))
  );
  const [sfElo, setSfElo] = useState<number | 'max'>(() => closestSfPreset(defaultOppElo));
  const opponentElo = opponentMode === 'maia' ? maiaElo : sfElo === 'max' ? 2800 : sfElo;

  const domCountRef = useRef(0);
  const slippedCountRef = useRef(0);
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
    slippedCountRef.current = 0;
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
    const nextOpp = pickSparringOpponentElo(rec.targetElo ?? userElo, rec.goal);
    setMaiaElo(
      Math.min(1900, Math.max(1100, Math.round(normalizeEloForMaia(nextOpp, eloSource) / 100) * 100))
    );
    setSfElo(closestSfPreset(nextOpp));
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
      const now = new Date();
      const baseCard = current.card ?? createEmptyCard(now);
      const rBefore = getCardRetrievability('conversion_sparring', baseCard, now);
      const grade = outcome === 'won' ? Rating.Good : Rating.Again;
      const nextCard = scheduleCard('conversion_sparring', baseCard, grade, now).card;
      const leech = isLeechCard(nextCard);
      await db.sparringPositions
        .update(current.id, {
          attempts: current.attempts + 1,
          solvedCount: current.solvedCount + (outcome === 'won' ? 1 : 0),
          lastPlayedAt: now.getTime(),
          card: nextCard,
          due: nextCard.due.getTime(),
          leech,
        })
        .catch(() => undefined);
      void recordReviewLog({
        cardId: current.id,
        domain: 'conversion_sparring',
        pillar: 'conversionClock',
        rating: grade as 1 | 2 | 3 | 4,
        elapsedMs: Math.max(0, Math.round(current.initialClockSec * 1000 - clockMs)),
        hints: 0,
        wasLapse: outcome === 'lost',
        retrievabilityBefore: rBefore,
        contextMode: 'sparring',
        at: now.getTime(),
      });
    }

    const legacyDnaKey = current.goal === 'hold' ? 'steelmanSurvival' : 'quietAttack';
    await recordPillarEvidence('conversionClock', {
      solved: outcome === 'won',
      quality: outcome === 'won' ? 'good' : 'fail',
      source: 'drill',
      legacyDnaKey,
      legacyDelta: outcome === 'won' ? 22 : -10,
    });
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
        depth: 13,
        multiPv: 1,
        movetime: 1000,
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

      // Guard against single-ply horizon dips on tactical sacrifices in 'win' mode
      if (state.status === 'lost' && current.goal === 'win' && line) {
        const unambiguousBlunder =
          winProbUser <= 28 || scoreCpUser <= -220 || (mateUser !== null && mateUser < 0);
        if (!unambiguousBlunder && !chess.isGameOver()) {
          slippedCountRef.current += 1;
          if (slippedCountRef.current < 2) {
            state.status = 'playing';
          }
        }
      } else if (state.status === 'playing' && winProbUser >= 50) {
        slippedCountRef.current = 0;
      }

      if (state.status !== 'playing') {
        await finishRound(state.status, state.reason ?? 'Finished');
        return;
      }

      // 2. Fetch opponent reply (Maia-2 human brain if selected & ready, else Stockfish sparring Elo)
      let replyUci: string | null = null;
      if (opponentMode === 'maia' && maiaEngine.isReady()) {
        const normElo = normalizeEloForMaia(opponentElo, eloSource);
        replyUci = await maiaEngine.pickHumanMove(fenAfterUser, normElo);
        if (controller.signal.aborted || activeIdRef.current !== runId || finishedRef.current) return;
      }
      if (!replyUci) {
        replyUci = await stockfish.getSparringMove(fenAfterUser, {
          targetElo: opponentElo,
          movetime: 280,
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
        <div className="inline-flex rounded-full bg-[#18201c] p-0.5 text-[11px]">
          <button
            type="button"
            disabled={sparringPositions.length === 0}
            onClick={() => {
              if (effectiveSource === 'my_games') return;
              sfx.play('toggle');
              setSource('my_games');
              setIndex(0);
            }}
            className={`rounded-full px-3 py-1 font-medium transition cursor-pointer disabled:opacity-40 ${
              effectiveSource === 'my_games'
                ? 'bg-[#2a3730] text-[#e8ece6]'
                : 'text-[#a8b5ac] hover:text-[#e8ece6]'
            }`}
          >
            Blown Wins ({sparringPositions.length})
          </button>
          <button
            type="button"
            onClick={() => {
              if (effectiveSource === 'endgames') return;
              sfx.play('toggle');
              setSource('endgames');
              setIndex(0);
            }}
            className={`rounded-full px-3 py-1 font-medium transition cursor-pointer ${
              effectiveSource === 'endgames'
                ? 'bg-[#2a3730] text-[#e8ece6]'
                : 'text-[#a8b5ac] hover:text-[#e8ece6]'
            }`}
          >
            Endgames ({CORE_ENDGAMES.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <EngineOpponentControl
            engine={opponentMode}
            maiaReady={maiaReady}
            maiaElo={maiaElo}
            sfElo={sfElo}
            onChangeEngine={setOpponentMode}
            onChangeMaiaElo={setMaiaElo}
            onChangeSfElo={setSfElo}
          />
          <span className="rounded-full bg-[#212c26] px-2.5 py-1 font-mono text-[11px] text-[#c5d1c9]">
            +{current.incrementSec}s
          </span>
          <span
            title="Clock starts on first move and pauses while engine replies"
            className={`rounded-full px-3 py-1 font-mono text-xs font-semibold ${
              lowTime
                ? 'bg-[#d96b52]/20 text-[#f08c75]'
                : 'bg-[#18201c] text-[#d4b483]'
            }`}
          >
            {formatRapidClock(clockMs)}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
        <div className="flex w-full flex-col items-center">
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
          className="kyoto-surface swipe-surface flex min-w-0 flex-col justify-between gap-5 p-5 transition-transform duration-75"
          style={{
            transform: cardSwipe.dragX < 0 ? `translateX(${cardSwipe.dragX * 0.25}px)` : undefined,
          }}
        >
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-2">
                  <Swords className="h-4 w-4 text-[#7fb069]" />
                  <span className="text-lg font-semibold text-[#e8ece6]">{current.title}</span>
                </div>
                <div className="mt-0.5 text-xs text-[#a8b5ac]">{current.subtitle}</div>
              </div>
              <span
                className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  current.goal === 'win'
                    ? 'bg-[#7fb069]/18 text-[#9ad082]'
                    : 'bg-[#d4b483]/18 text-[#d4b483]'
                }`}
              >
                {current.goal === 'win' ? 'Win' : 'Hold 10'}
              </span>
            </div>

            {current.goal === 'hold' && (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#212c26]">
                <div
                  className="h-full rounded-full bg-[#7fb069] transition-all"
                  style={{ width: `${Math.min(100, (userMovesPlayed / 10) * 100)}%` }}
                />
              </div>
            )}

            <div className="flex items-center justify-between text-xs text-[#a8b5ac]">
              <span>
                {current.userColor === 'w' ? 'White' : 'Black'} · Move {userMovesPlayed}
                {current.goal === 'hold' ? '/10' : ''}
              </span>
              <span className="font-mono">
                {(index % list.length) + 1}/{list.length}
              </span>
            </div>

            {thinking && (
              <div className="flex items-center gap-2 text-xs text-[#d4b483]">
                <span className="h-1.5 w-1.5 rounded-full bg-[#d4b483] animate-ping" />
                Thinking...
              </div>
            )}

            {resultMsg && (
              <div
                className={`rounded-xl px-3.5 py-2.5 text-xs font-medium ${
                  status === 'won'
                    ? 'bg-[#7fb069]/18 text-[#9ad082]'
                    : 'bg-[#d96b52]/18 text-[#f08c75]'
                }`}
              >
                {resultMsg} · {userMovesPlayed}m · {formatRapidClock(clockMs)}
              </div>
            )}

            <div className="flex items-center justify-between pt-1">
              <button
                type="button"
                onClick={() => {
                  sfx.play('toggle');
                  resetToPosition(current);
                }}
                className="flex items-center gap-1.5 rounded-full bg-[#212c26] px-3.5 py-1.5 text-xs font-medium text-[#e8ece6] transition hover:bg-[#2a3730] cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Retry
              </button>

              <button
                type="button"
                onClick={handleNext}
                className="rounded-full bg-[#212c26] px-4 py-1.5 text-xs font-medium text-[#e8ece6] transition hover:bg-[#2a3730] cursor-pointer"
              >
                Skip
              </button>
            </div>
          </div>

          {status !== 'playing' && <SwipeNextPill onNext={handleNext} />}
        </div>
      </div>
    </div>
  );
};
