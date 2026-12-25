import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ArrowRight, Check, X } from 'lucide-react';
import { ChessBoard } from '../components/ChessBoard';
import { db, incrementSessionsCompleted } from '../db/database';
import {
  formatNextDue,
  gradeAndAdvanceCard,
  resolveReviewDrill,
  type ResolvedFsrsDrill,
} from '../engine/fsrsManager';
import { recordPillarEvidence } from '../engine/learnerModel';
import { formatMove, formatUciMove, useNotationStyle } from '../engine/notation';
import { loadCompiledRepertoire } from '../engine/openingLoader';
import { applyOpeningOverlay } from '../engine/openingOverlay';
import {
  applySrsAttempt,
  computePersonalPaceMs,
  formatInterval,
} from '../engine/openingSrs';
import {
  decodeResponseCard,
  gradeOpeningMove,
  TAG_LABELS,
} from '../engine/openingTrainer';
import { applyUciMove, moveToUci } from '../engine/physics';
import { seedCacheFromPrecomputed } from '../engine/positionCache';
import {
  judgeStandardPuzzleMove,
  judgeSteelmanMove,
  type PuzzleEvalBaseline,
} from '../engine/puzzleJudge';
import {
  clearActiveWorkout,
  saveActiveWorkout,
  shouldShowTiltWrapUp,
  type PersistedWorkoutState,
} from '../engine/sessionComposer';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';
import type {
  Color,
  CustomRepertoireRecord,
  FsrsCardRecord,
  NoveltyRecord,
  RepertoireOpponentNode,
  RepertoirePlayerNode,
  RepertoireProgressRecord,
} from '../types';

interface DailyWorkoutViewProps {
  workout: PersistedWorkoutState;
  fsrsCards: FsrsCardRecord[];
  repertoireProgress: RepertoireProgressRecord[];
  customReps: CustomRepertoireRecord[];
  novelties: NoveltyRecord[];
  targetRating?: number;
  onFinish: () => Promise<void>;
  onExit: () => Promise<void>;
}

const EMPTY_SHAPES: DrawShape[] = [];
const MAX_STRIKES = 2;

const STAGE_TAG: Record<FsrsCardRecord['stage'], string> = {
  ANCHOR: 'Exact',
  ISOMORPHIC_1: 'B1',
  ISOMORPHIC_2: 'B2',
  MASTERED: 'Done',
};

interface ActiveStepData {
  chip: string;
  fen: string;
  orientation: Color;
  lastMove?: [Key, Key];
  expectedUci?: string;
  openingNode?: RepertoirePlayerNode;
  openingRecord?: RepertoireProgressRecord;
  deviationLabel?: string;
  fsrsCard?: FsrsCardRecord;
  drill?: ResolvedFsrsDrill;
  guided?: boolean;
}

export const DailyWorkoutView: React.FC<DailyWorkoutViewProps> = ({
  workout: initialWorkout,
  fsrsCards,
  repertoireProgress,
  customReps,
  novelties,
  targetRating,
  onFinish,
  onExit,
}) => {
  const notationStyle = useNotationStyle();
  const [state, setState] = useState<PersistedWorkoutState>(initialWorkout);
  const [done, setDone] = useState(initialWorkout.currentIndex >= initialWorkout.steps.length);
  const [loadingStep, setLoadingStep] = useState(false);
  const [stepData, setStepData] = useState<ActiveStepData | null>(null);
  const [fen, setFen] = useState(new Chess().fen());
  const [orientation, setOrientation] = useState<Color>('w');
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [activePv, setActivePv] = useState<string[]>([]);
  const [pvStep, setPvStep] = useState(0);
  const [pliesProved, setPliesProved] = useState(0);
  const [wrongCount, setWrongCount] = useState(0);
  const [stepResolved, setStepResolved] = useState(false);
  const [stepMissed, setStepMissed] = useState(false);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'good' | 'warn' | 'bad'; text: string } | null>(
    null
  );
  const [snapVersion, setSnapVersion] = useState(0);
  const [evalBaseline, setEvalBaseline] = useState<PuzzleEvalBaseline | undefined>(undefined);
  const [earliestDueAfter, setEarliestDueAfter] = useState<number | null>(null);

  const stepStartRef = useRef(Date.now());
  const finishedSessionRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);

  const paceMs = useMemo(() => computePersonalPaceMs(repertoireProgress), [repertoireProgress]);
  const cardById = useMemo(() => new Map(fsrsCards.map((c) => [c.id, c])), [fsrsCards]);
  const progById = useMemo(
    () => new Map(repertoireProgress.map((r) => [r.id, r])),
    [repertoireProgress]
  );

  const step = !done ? state.steps[state.currentIndex] ?? null : null;

  useEffect(() => {
    return () => {
      runIdRef.current++;
      abortRef.current?.abort();
    };
  }, []);

  // Load current step data strictly via existing loaders/resolvers
  useEffect(() => {
    if (!step || done) return;
    let cancelled = false;
    setLoadingStep(true);
    setStepResolved(false);
    setStepMissed(false);
    setFeedback(null);
    setWrongCount(0);
    setPvStep(0);
    setPliesProved(0);
    setEvalBaseline(undefined);

    (async () => {
      try {
        if (step.kind === 'opening_node') {
          const rawRep = await loadCompiledRepertoire(step.repId);
          if (cancelled) return;
          if (!rawRep) {
            setStepData(null);
            setStepResolved(true);
            return;
          }
          const rep = applyOpeningOverlay(rawRep, customReps, novelties).rep;
          const node = rep.nodes[step.nodeKey];
          if (!node || node.kind !== 'player') {
            setStepData(null);
            setStepResolved(true);
            return;
          }
          const rec = progById.get(`${rep.id}|${step.nodeKey}`);
          const guided = !rec || ((rec.guidedViews ?? 0) === 0 && rec.attempts === 0);
          const chip =
            step.contextMode === 'cold' ? 'Opening · Cold' : guided ? 'Opening · New' : 'Opening';
          setStepData({
            chip,
            fen: node.fen,
            orientation: rep.color,
            expectedUci: rec?.overrideMoveUci || node.best.uci,
            openingNode: node,
            openingRecord: rec,
            guided,
          });
          setFen(node.fen);
          setOrientation(rep.color);
          setLastMove(undefined);
          setActivePv(node.best.pv);
        } else if (step.kind === 'opening_deviation_punish') {
          const rawRep = await loadCompiledRepertoire(step.repId);
          if (cancelled) return;
          const opp = rawRep?.nodes[step.oppNodeKey] as RepertoireOpponentNode | undefined;
          const rawCard = opp?.cards[step.opponentMoveUci];
          if (!rawRep || !opp || opp.kind !== 'opponent' || !rawCard) {
            setStepData(null);
            setStepResolved(true);
            return;
          }
          const decoded = decodeResponseCard(rawCard);
          const sim = new Chess(opp.fen);
          const oppMv = applyUciMove(sim, step.opponentMoveUci);
          if (!oppMv || !decoded.replyUci) {
            setStepData(null);
            setStepResolved(true);
            return;
          }
          const afterFen = sim.fen();
          setStepData({
            chip: 'Deviation',
            fen: afterFen,
            orientation: rawRep.color,
            lastMove: [oppMv.from as Key, oppMv.to as Key],
            expectedUci: decoded.replyUci,
            deviationLabel: TAG_LABELS[decoded.tagName],
            openingRecord: progById.get(`${rawRep.id}|dev|${step.oppNodeKey}|${step.opponentMoveUci}`),
          });
          setFen(afterFen);
          setOrientation(rawRep.color);
          setLastMove([oppMv.from as Key, oppMv.to as Key]);
          setActivePv(decoded.pvUci);
        } else {
          const card = cardById.get(step.cardId);
          if (!card) {
            setStepData(null);
            setStepResolved(true);
            return;
          }
          const drill = await resolveReviewDrill(card, targetRating);
          if (cancelled) return;
          seedCacheFromPrecomputed(drill.fen, drill.precomputedLines, drill.precomputedBranches);
          const turn = new Chess(drill.fen).turn() as Color;
          setStepData({
            chip:
              step.kind === 'steelman_defense'
                ? 'Defense'
                : `Tactic · ${STAGE_TAG[card.stage]}`,
            fen: drill.fen,
            orientation: turn,
            fsrsCard: card,
            drill,
          });
          setFen(drill.fen);
          setOrientation(turn);
          setLastMove(undefined);
          setActivePv(drill.pvUci);
        }
        stepStartRef.current = Date.now();
      } finally {
        if (!cancelled) {
          setLoadingStep(false);
          setSnapVersion((v) => v + 1);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [state.currentIndex, done]);

  const recordSessionComplete = async (finalState: PersistedWorkoutState) => {
    if (finishedSessionRef.current) return;
    finishedSessionRef.current = true;
    const completedAt = Date.now();
    const total = Math.max(1, finalState.currentIndex);
    const accuracyPct = Math.round((finalState.solvedCount / total) * 100);
    if (db?.trainingSessions && typeof db.trainingSessions.put === 'function') {
      await db.trainingSessions
        .put({
          id: `workout-${completedAt}`,
          mode: 'daily_workout',
          startedAt: finalState.startedAt,
          completedAt,
          accuracyPct,
          itemsCompleted: finalState.currentIndex,
          summary: {
            durationMin: finalState.duration,
            solvedCount: finalState.solvedCount,
          },
        })
        .catch(() => undefined);
    }
    await clearActiveWorkout();
    await incrementSessionsCompleted();
    setDone(true);
  };

  const commitStepOutcome = async (solved: boolean, nextDueMs?: number) => {
    const elapsedMs = Math.max(250, Date.now() - stepStartRef.current);
    setStepResolved(true);
    setStepMissed(!solved);
    if (typeof nextDueMs === 'number') {
      setEarliestDueAfter((prev) => (prev === null ? nextDueMs : Math.min(prev, nextDueMs)));
    }
    const nextState: PersistedWorkoutState = {
      ...state,
      solvedCount: state.solvedCount + (solved ? 1 : 0),
      totalMs: state.totalMs + elapsedMs,
      consecutiveMisses: solved ? 0 : state.consecutiveMisses + 1,
    };
    setState(nextState);
    await saveActiveWorkout(nextState);
  };

  const advanceStep = async () => {
    sfx.play('toggle');
    const nextIdx = state.currentIndex + 1;
    const nextState: PersistedWorkoutState = {
      ...state,
      currentIndex: nextIdx,
    };
    setState(nextState);
    if (nextIdx >= state.steps.length) {
      await recordSessionComplete(nextState);
    } else {
      await saveActiveWorkout(nextState);
    }
  };

  const handleWrapUp = async () => {
    sfx.play('toggle');
    await recordSessionComplete(state);
  };

  const handleMove = async (from: string, to: string, promotion?: string) => {
    if (!step || !stepData || stepResolved || checkingEngine || loadingStep) {
      setSnapVersion((v) => v + 1);
      return;
    }

    let chess: Chess;
    try {
      chess = new Chess(fen);
    } catch {
      setSnapVersion((v) => v + 1);
      return;
    }

    const elapsedMs = Math.max(250, Date.now() - stepStartRef.current);

    // --- Opening node / Deviation punishment (0 ms grading) ---
    if (step.kind === 'opening_node' || step.kind === 'opening_deviation_punish') {
      let mv = null;
      try {
        mv = chess.move(promotion ? { from, to, promotion } : { from, to });
      } catch {
        mv = null;
      }
      if (!mv) {
        setSnapVersion((v) => v + 1);
        return;
      }
      const playedUci = moveToUci(mv);

      if (step.kind === 'opening_node' && stepData.openingNode) {
        const verdict = gradeOpeningMove(
          stepData.openingNode,
          playedUci,
          stepData.openingRecord?.overrideMoveUci
        );
        if (verdict.kind === 'perfect') {
          playChessMoveSound(mv, chess.inCheck());
          setFen(chess.fen());
          setLastMove([from as Key, to as Key]);
          const res = applySrsAttempt({
            existing: stepData.openingRecord,
            repId: step.repId,
            nodeKey: step.nodeKey,
            mode: stepData.guided ? 'guided' : 'unguided',
            outcome: 'perfect',
            elapsedMs,
            paceMs,
            ply: stepData.openingNode.ply,
            contextMode: step.contextMode,
            logReview: !stepData.guided,
            now: new Date(),
          });
          if (!res.sandbox) {
            await db.repertoireProgress.put(res.record);
          }
          if (!stepData.guided) {
            await recordPillarEvidence('openingMastery', {
              solved: true,
              quality: res.rating === 'instant' ? 'perfect' : res.rating === 'solid' ? 'good' : 'hard',
              source: 'srs',
            });
          }
          setFeedback({ tone: 'good', text: res.nextIntervalLabel });
          await commitStepOutcome(true, res.record.due);
        } else if (verdict.kind === 'sound_alt') {
          sfx.play('toggle');
          const res = applySrsAttempt({
            existing: stepData.openingRecord,
            repId: step.repId,
            nodeKey: step.nodeKey,
            mode: 'unguided',
            outcome: 'sound_alt',
            elapsedMs,
            paceMs,
            ply: stepData.openingNode.ply,
            contextMode: step.contextMode,
            logReview: true,
            now: new Date(),
          });
          if (!res.sandbox) {
            await db.repertoireProgress.put(res.record);
          }
          setFeedback({
            tone: 'warn',
            text: `Sound alt · main line is ${formatUciMove(fen, verdict.expectedUci, notationStyle)}`,
          });
          await commitStepOutcome(true, res.record.due);
        } else {
          sfx.play('wrong');
          setSnapVersion((v) => v + 1);
          const res = applySrsAttempt({
            existing: stepData.openingRecord,
            repId: step.repId,
            nodeKey: step.nodeKey,
            mode: 'unguided',
            outcome: 'wrong',
            elapsedMs,
            paceMs,
            ply: stepData.openingNode.ply,
            contextMode: step.contextMode,
            playedWrongUci: playedUci,
            logReview: true,
            now: new Date(),
          });
          if (!res.sandbox) {
            await db.repertoireProgress.put(res.record);
          }
          await recordPillarEvidence('openingMastery', {
            solved: false,
            quality: 'fail',
            source: 'srs',
          });
          setFeedback({
            tone: 'bad',
            text: `Best: ${formatUciMove(fen, verdict.expectedUci, notationStyle)}`,
          });
          await commitStepOutcome(false, res.record.due);
        }
        return;
      }

      if (step.kind === 'opening_deviation_punish' && stepData.expectedUci) {
        const isHit = playedUci === stepData.expectedUci;
        const devKey = `dev|${step.oppNodeKey}|${step.opponentMoveUci}`;
        if (isHit) {
          playChessMoveSound(mv, chess.inCheck());
          setFen(chess.fen());
          setLastMove([from as Key, to as Key]);
        } else {
          sfx.play('wrong');
          setSnapVersion((v) => v + 1);
        }
        const res = applySrsAttempt({
          existing: stepData.openingRecord,
          repId: step.repId,
          nodeKey: devKey,
          mode: 'unguided',
          outcome: isHit ? 'perfect' : 'wrong',
          elapsedMs,
          paceMs,
          source: 'deviation_card',
          logReview: true,
          now: new Date(),
        });
        if (!res.sandbox) {
          await db.repertoireProgress.put(res.record);
        }
        await recordPillarEvidence('openingMastery', {
          solved: isHit,
          quality: isHit ? 'good' : 'fail',
          source: 'srs',
        });
        setFeedback({
          tone: isHit ? 'good' : 'bad',
          text: isHit
            ? `Punished (${stepData.deviationLabel ?? 'deviation'}) · ${formatInterval(res.record.due - Date.now())}`
            : `Best punish: ${formatUciMove(fen, stepData.expectedUci, notationStyle)}`,
        });
        await commitStepOutcome(isHit, res.record.due);
        return;
      }
    }

    // --- Tactical transfer / Steelman defense ---
    if (!stepData.fsrsCard || !stepData.drill) return;
    const runId = ++runIdRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setCheckingEngine(true);

    try {
      const targetUserPlies = Math.max(1, Math.min(3, Math.ceil(stepData.drill.pvUci.length / 2)));
      if (step.kind === 'steelman_defense') {
        const sRes = await judgeSteelmanMove({
          fen,
          from,
          to,
          promotion,
          sideToPlay: orientation,
          bestPvUci: activePv,
          steelmanPliesDone: pliesProved,
          onOriginalPv: pvStep === 0,
          startFen: stepData.drill.fen,
          precomputedLines: stepData.drill.precomputedLines,
          precomputedBranches: stepData.drill.precomputedBranches,
          signal: controller.signal,
        });
        if (runId !== runIdRef.current) return;
        if (sRes.outcome === 'illegal') {
          setSnapVersion((v) => v + 1);
          return;
        }
        if (sRes.outcome === 'engine_error') {
          setSnapVersion((v) => v + 1);
          setFeedback({ tone: 'warn', text: sRes.message });
          return;
        }
        if (sRes.outcome === 'wrong') {
          sfx.play('wrong');
          setSnapVersion((v) => v + 1);
          const nextWrong = wrongCount + 1;
          setWrongCount(nextWrong);
          if (nextWrong >= MAX_STRIKES) {
            const { updated } = await gradeAndAdvanceCard(
              stepData.fsrsCard,
              {
                solvedFirstTry: false,
                hintsUsed: 0,
                failed: true,
                targetUserPlies: 3,
                timeTakenSec: elapsedMs / 1000,
                timeLimitSec: 30,
              },
              null
            );
            await recordPillarEvidence('conversionClock', {
              solved: false,
              quality: 'fail',
              source: 'srs',
            });
            setFeedback({ tone: 'bad', text: `Out of tries · ${formatNextDue(updated.due)}` });
            await commitStepOutcome(false, updated.due);
          } else {
            setFeedback({
              tone: 'bad',
              text: `${formatMove(sRes.move, { style: notationStyle })} drops ${sRes.dropPct.toFixed(0)}% (1 try left)`,
            });
          }
          return;
        }
        playChessMoveSound(sRes.move, sRes.inCheck);
        setFen(sRes.nextFen);
        setLastMove(sRes.oppLastMove ?? sRes.lastMove);
        if (sRes.outcome === 'solved') {
          sfx.play('solve');
          const { updated } = await gradeAndAdvanceCard(
            stepData.fsrsCard,
            {
              solvedFirstTry: wrongCount === 0,
              hintsUsed: 0,
              targetUserPlies: 3,
              timeTakenSec: elapsedMs / 1000,
              timeLimitSec: 30,
            },
            null
          );
          await recordPillarEvidence('conversionClock', {
            solved: true,
            quality: wrongCount === 0 ? 'good' : 'hard',
            source: 'srs',
          });
          setFeedback({ tone: 'good', text: `Held · ${formatNextDue(updated.due)}` });
          await commitStepOutcome(true, updated.due);
        } else {
          setPliesProved(sRes.nextSteelmanPlies);
          setFeedback({ tone: 'warn', text: 'Keep holding' });
        }
        return;
      }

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
        startFen: stepData.drill.fen,
        baseline: evalBaseline,
        canNudge: false,
        precomputedLines: stepData.drill.precomputedLines,
        precomputedBranches: stepData.drill.precomputedBranches,
        signal: controller.signal,
      });
      if (runId !== runIdRef.current) return;
      if (res.outcome === 'illegal') {
        setSnapVersion((v) => v + 1);
        return;
      }
      if (res.outcome === 'engine_error') {
        setSnapVersion((v) => v + 1);
        setFeedback({ tone: 'warn', text: res.message });
        return;
      }
      if ('baseline' in res && res.baseline) {
        setEvalBaseline(res.baseline);
      }
      if (res.outcome === 'wrong' || res.outcome === 'playable') {
        sfx.play('wrong');
        setSnapVersion((v) => v + 1);
        const nextWrong = wrongCount + 1;
        setWrongCount(nextWrong);
        if (nextWrong >= MAX_STRIKES) {
          const { updated } = await gradeAndAdvanceCard(
            stepData.fsrsCard,
            {
              solvedFirstTry: false,
              hintsUsed: 0,
              failed: true,
              targetUserPlies,
              timeTakenSec: elapsedMs / 1000,
              timeLimitSec: 25,
            },
            stepData.drill.corpusId
          );
          await recordPillarEvidence('tacticalSpeed', {
            solved: false,
            quality: 'fail',
            source: 'srs',
          });
          setFeedback({
            tone: 'bad',
            text: `Missed · ${formatUciMove(fen, activePv[pvStep] ?? '', notationStyle)} · ${formatNextDue(updated.due)}`,
          });
          await commitStepOutcome(false, updated.due);
        } else {
          setFeedback({
            tone: 'bad',
            text: `${formatMove(res.move, { style: notationStyle })} is wrong (1 try left)`,
          });
        }
        return;
      }
      playChessMoveSound(res.move, res.inCheck);
      setFen(res.nextFen);
      setLastMove(res.oppLastMove ?? res.lastMove);
      if (res.outcome === 'solved') {
        sfx.play('solve');
        const { updated } = await gradeAndAdvanceCard(
          stepData.fsrsCard,
          {
            solvedFirstTry: wrongCount === 0,
            hintsUsed: 0,
            targetUserPlies,
            timeTakenSec: elapsedMs / 1000,
            timeLimitSec: 25,
          },
          stepData.drill.corpusId
        );
        await recordPillarEvidence('tacticalSpeed', {
          solved: true,
          quality: wrongCount === 0 ? 'good' : 'hard',
          source: 'srs',
        });
        setFeedback({ tone: 'good', text: `Clean · ${formatNextDue(updated.due)}` });
        await commitStepOutcome(true, updated.due);
      } else {
        setPliesProved(res.nextPliesProved);
        setActivePv(res.nextActivePv);
        setPvStep(res.nextPvStep);
        setFeedback({ tone: 'warn', text: 'Keep going' });
      }
    } finally {
      if (runId === runIdRef.current) {
        setCheckingEngine(false);
        abortRef.current = null;
      }
    }
  };

  if (done) {
    const completedCount = Math.max(1, state.currentIndex);
    const avgSec = (state.totalMs / completedCount / 1000).toFixed(1);
    return (
      <div className="kyoto-surface mx-auto max-w-md space-y-5 p-6 text-center">
        <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-[#7fb069]/20 text-[#7fb069]">
          <Check className="h-5 w-5" />
        </div>
        <h2 className="text-lg font-semibold text-[#e8ece6]">Session complete</h2>
        <div className="grid grid-cols-3 gap-2.5">
          <div className="kyoto-inset p-3">
            <div className="text-[10px] text-[#85948b]">Solved</div>
            <div className="mt-0.5 font-mono text-lg font-semibold text-[#7fb069]">
              {state.solvedCount}/{state.currentIndex}
            </div>
          </div>
          <div className="kyoto-inset p-3">
            <div className="text-[10px] text-[#85948b]">Avg Pace</div>
            <div className="mt-0.5 font-mono text-lg font-semibold text-[#e8ece6]">
              {avgSec}s
            </div>
          </div>
          <div className="kyoto-inset p-3">
            <div className="text-[10px] text-[#85948b]">Next Due</div>
            <div className="mt-0.5 font-mono text-sm font-semibold text-[#d4b483]">
              {earliestDueAfter ? formatNextDue(earliestDueAfter) : 'Later'}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void onFinish()}
          className="rounded-full bg-[#7fb069] px-6 py-2 text-xs font-semibold text-[#111614] hover:brightness-105 cursor-pointer"
        >
          Done
        </button>
      </div>
    );
  }

  const shapes: DrawShape[] =
    stepData?.guided && stepData.expectedUci && !stepResolved
      ? [
          {
            orig: stepData.expectedUci.slice(0, 2) as Key,
            dest: stepData.expectedUci.slice(2, 4) as Key,
            brush: 'blue',
          },
        ]
      : EMPTY_SHAPES;

  const progressPct = Math.round(
    (Math.min(state.currentIndex + (stepResolved ? 1 : 0), state.steps.length) /
      Math.max(1, state.steps.length)) *
      100
  );

  return (
    <div className="space-y-4">
      {/* Slim Header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="font-mono text-xs font-semibold text-[#e8ece6]">
            {Math.min(state.currentIndex + 1, state.steps.length)} / {state.steps.length}
          </span>
          <span className="text-[11px] text-[#85948b]">{state.duration}m</span>
          {stepData && (
            <span className="rounded-full bg-[#212c26] px-2.5 py-0.5 text-[11px] font-semibold text-[#d4b483]">
              {stepData.chip}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void onExit()}
          className="flex h-8 items-center gap-1 rounded-full bg-[#18201c] px-3 text-xs text-[#a8b5ac] transition hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
        >
          <X className="h-3.5 w-3.5" />
          Exit
        </button>
      </div>

      <div className="h-1 w-full overflow-hidden rounded-full bg-[#212c26]">
        <div
          className="h-full rounded-full bg-[#7fb069] transition-all duration-200"
          style={{ width: `${progressPct}%` }}
        />
      </div>

      {/* Inline Tilt Guard (3 consecutive misses -> offer clean Wrap up) */}
      {shouldShowTiltWrapUp(state.consecutiveMisses) && (
        <div className="flex items-center justify-between gap-3 rounded-xl bg-[#d4b483]/15 px-3.5 py-2 text-xs text-[#d4b483]">
          <span>3 misses in a row — good spot to stop fresh or keep going.</span>
          <button
            type="button"
            onClick={() => void handleWrapUp()}
            className="shrink-0 rounded-full bg-[#d4b483] px-3 py-1 text-[11px] font-semibold text-[#111614] cursor-pointer"
          >
            Wrap up
          </button>
        </div>
      )}

      {loadingStep || !stepData ? (
        <div className="kyoto-surface flex h-64 items-center justify-center text-xs text-[#a8b5ac]">
          {loadingStep ? 'Loading board…' : 'Card unavailable — tap Next.'}
          {!loadingStep && (
            <button
              type="button"
              onClick={() => void advanceStep()}
              className="ml-3 rounded-full bg-[#7fb069] px-3.5 py-1 text-xs font-semibold text-[#111614] cursor-pointer"
            >
              Next
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
          <div className="flex w-full flex-col items-center">
            <ChessBoard
              fen={fen}
              orientation={orientation}
              mode={stepResolved || checkingEngine ? 'viewOnly' : 'play'}
              interactiveColor={orientation}
              lastMove={lastMove}
              shapes={shapes}
              onMove={handleMove}
              boardSyncKey={snapVersion}
              sizeClass="w-full max-w-[540px]"
            />
          </div>

          <div className="kyoto-surface space-y-4 p-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className={`h-2.5 w-2.5 rounded-full ring-1 ring-white/25 ${
                    orientation === 'w' ? 'bg-[#e8ece6]' : 'bg-[#111614]'
                  }`}
                />
                <span className="text-base font-semibold text-[#e8ece6]">
                  {orientation === 'w' ? 'White to move' : 'Black to move'}
                </span>
              </div>
              {checkingEngine && (
                <span className="h-2 w-2 rounded-full bg-[#d4b483] animate-ping" />
              )}
            </div>

            <div className="text-xs text-[#a8b5ac]">
              {step?.kind === 'opening_node' && stepData.guided
                ? `Play ${formatUciMove(fen, stepData.expectedUci ?? '', notationStyle)} (follow arrow)`
                : step?.kind === 'opening_node'
                  ? step.contextMode === 'cold'
                    ? 'Recall your prepared move'
                    : 'Play your opening move'
                  : step?.kind === 'opening_deviation_punish'
                    ? 'Punish the opponent deviation'
                    : step?.kind === 'steelman_defense'
                      ? 'Hold the position'
                      : 'Find the best move'}
            </div>

            {feedback && (
              <div
                className={`rounded-xl px-3.5 py-2 text-xs font-medium ${
                  feedback.tone === 'good'
                    ? 'bg-[#7fb069]/18 text-[#9ad082]'
                    : feedback.tone === 'warn'
                      ? 'bg-[#d4b483]/18 text-[#d4b483]'
                      : 'bg-[#d96b52]/18 text-[#f08c75]'
                }`}
              >
                {feedback.text}
              </div>
            )}

            {stepResolved && (
              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void advanceStep()}
                  className="flex h-10 items-center gap-2 rounded-full bg-[#7fb069] px-5 text-xs font-semibold text-[#111614] hover:brightness-105 cursor-pointer"
                >
                  {state.currentIndex + 1 >= state.steps.length ? 'Finish' : 'Next'}
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
                {stepMissed && (
                  <span className="text-[11px] text-[#85948b]">Queued sooner</span>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
