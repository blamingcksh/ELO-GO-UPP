import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Check, Layers, Lightbulb, Lock } from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../components/ChessBoard';
import { HoldButton, SwipeNextPill } from '../components/GestureControls';
import { InteractiveLinePlayer } from '../components/InteractiveLinePlayer';
import { incrementSessionsCompleted } from '../db/database';
import {
  formatNextDue,
  gradeAndAdvanceCard,
  resolveReviewDrill,
  sortDueFsrsCards,
  type ResolvedFsrsDrill,
} from '../engine/fsrsManager';
import { recordPillarEvidence } from '../engine/learnerModel';
import {
  formatDrillTitle,
  formatMotifLabel,
  formatMove,
  useNotationStyle,
} from '../engine/notation';
import { analyzeCausalDiff, moveToUci } from '../engine/physics';
import { seedCacheFromPrecomputed } from '../engine/positionCache';
import {
  buildReplayBranches,
  formatNudgeFeedback,
  formatRejectReasonDetail,
  judgeStandardPuzzleMove,
  judgeSteelmanMove,
  type PuzzleEvalBaseline,
} from '../engine/puzzleJudge';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';
import { stockfish } from '../engine/stockfish';
import { useSwipe } from '../hooks/useGestures';
import type { Color, FsrsCardRecord, FsrsStage, MomentRecord, WoodpeckerSetRecord } from '../types';
import { WoodpeckerSprint } from './WoodpeckerSprint';

interface IsomorphicQueueProps {
  allCards: FsrsCardRecord[];
  moments?: MomentRecord[];
  woodpeckerSets?: WoodpeckerSetRecord[];
  now?: number;
  blindLensMode?: boolean;
  repeatSeconds?: number;
  thinkLockSeconds?: number;
  targetRating?: number;
  hideModeBar?: boolean;
  onBackToTrain?: () => void;
  onRefreshData: () => Promise<void>;
  onGoToAutopsy: () => void;
}

const MAX_STRIKES = 2;
const EMPTY_SHAPES: DrawShape[] = [];

const STAGE_LABEL: Record<FsrsStage, string> = {
  ANCHOR: 'Exact Game',
  ISOMORPHIC_1: 'New Board 1',
  ISOMORPHIC_2: 'New Board 2',
  MASTERED: 'Mastered',
};

const TRANSFORM_BADGE: Record<ResolvedFsrsDrill['transformApplied'], string | null> = {
  NONE: null,
  COLOR_FLIP: 'Color Flipped',
  FILE_MIRROR: 'Mirrored',
  COLOR_AND_FILE_MIRROR: 'Flipped + Mirrored',
};

export const IsomorphicQueue: React.FC<IsomorphicQueueProps> = ({
  allCards,
  moments = [],
  woodpeckerSets = [],
  now: nowProp,
  blindLensMode = true,
  repeatSeconds = 25,
  thinkLockSeconds = 0,
  targetRating,
  hideModeBar = false,
  onBackToTrain,
  onRefreshData,
  onGoToAutopsy,
}) => {
  const [repeatMode, setRepeatMode] = useState<'fsrs' | 'woodpecker'>('fsrs');
  const notationStyle = useNotationStyle();
  const [practiceEarly, setPracticeEarly] = useState(false);
  const [earlyIdx, setEarlyIdx] = useState(0);
  const [pinnedCardId, setPinnedCardId] = useState<string | null>(null);
  const now = nowProp ?? Date.now();
  const dueCards = useMemo(
    () => sortDueFsrsCards(allCards.filter((c) => c.due <= now), now),
    [allCards, now]
  );
  const isPracticeSandbox = dueCards.length === 0 && practiceEarly;
  const activePool = dueCards.length > 0 ? dueCards : practiceEarly ? allCards : [];

  const stageCounts = useMemo(() => {
    const counts: Record<FsrsStage, number> = {
      ANCHOR: 0,
      ISOMORPHIC_1: 0,
      ISOMORPHIC_2: 0,
      MASTERED: 0,
    };
    for (const c of allCards) counts[c.stage]++;
    return counts;
  }, [allCards]);

  const earliestFutureDue = useMemo(() => {
    const future = allCards.filter((c) => c.due > now);
    if (future.length === 0) return null;
    return Math.min(...future.map((c) => c.due));
  }, [allCards, now]);

  // Lock onto the active card until the user explicitly hits Next so background ticks
  // or DB refreshes after finishing never hijack the board mid-replay.
  const activeCard = useMemo(() => {
    if (pinnedCardId) {
      const pinned = allCards.find((c) => c.id === pinnedCardId);
      if (pinned) return pinned;
    }
    if (dueCards.length > 0) return dueCards[0] ?? null;
    if (practiceEarly && allCards.length > 0) {
      return allCards[earlyIdx % allCards.length];
    }
    return null;
  }, [pinnedCardId, allCards, dueCards, practiceEarly, earlyIdx]);

  useEffect(() => {
    if (activeCard && !pinnedCardId) {
      setPinnedCardId(activeCard.id);
    }
  }, [activeCard?.id, pinnedCardId]);

  const [drill, setDrill] = useState<ResolvedFsrsDrill | null>(null);
  const [loadingDrill, setLoadingDrill] = useState(false);
  const [fen, setFen] = useState<string>(new Chess().fen());
  const [orientation, setOrientation] = useState<Color>('w');
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [replayShapes, setReplayShapes] = useState<DrawShape[]>(EMPTY_SHAPES);
  const [activePv, setActivePv] = useState<string[]>([]);
  const [pvStep, setPvStep] = useState(0);
  const [pliesProved, setPliesProved] = useState(0);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const [wrongCount, setWrongCount] = useState(0);
  const [hintsUsed, setHintsUsed] = useState(0);
  const [nudgeUsed, setNudgeUsed] = useState(false);
  const [evalBaseline, setEvalBaseline] = useState<PuzzleEvalBaseline | undefined>(undefined);
  const [solved, setSolved] = useState(false);
  const [failedOutcome, setFailedOutcome] = useState(false);
  const [nextDueText, setNextDueText] = useState<string | null>(null);
  const [gradeLabel, setGradeLabel] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'info' | 'success'; text: string } | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(repeatSeconds);
  const [thinkLockLeft, setThinkLockLeft] = useState(thinkLockSeconds);
  const [snapVersion, setSnapVersion] = useState(0);
  const [playedLineUci, setPlayedLineUci] = useState<string[]>([]);
  const [branchContinuationPv, setBranchContinuationPv] = useState<string[]>([]);
  const [replayBranch, setReplayBranch] = useState<'yours' | 'best'>('best');
  const finishedRef = useRef(false);
  const loadedCardKeyRef = useRef<string | null>(null);
  const replySoundTimerRef = useRef<number | null>(null);
  const playedLineRef = useRef<string[]>([]);
  const branchContinuationRef = useRef<string[]>([]);
  const activeRunIdRef = useRef(0);
  const judgeAbortRef = useRef<AbortController | null>(null);
  const repeatSecondsRef = useRef(repeatSeconds);
  repeatSecondsRef.current = repeatSeconds;
  const thinkLockRef = useRef(thinkLockSeconds);
  thinkLockRef.current = thinkLockSeconds;

  useEffect(() => {
    return () => {
      activeRunIdRef.current++;
      judgeAbortRef.current?.abort();
      if (replySoundTimerRef.current !== null) {
        window.clearTimeout(replySoundTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!activeCard) {
      loadedCardKeyRef.current = null;
      setLoadingDrill(false);
      setDrill(null);
      return;
    }
    const cardKey = `${activeCard.id}|${activeCard.stage}|${activeCard.card.reps}`;
    // Don't reload while the user is looking at the solved replay of this exact card
    if (finishedRef.current && loadedCardKeyRef.current?.startsWith(`${activeCard.id}|`)) {
      return;
    }
    if (loadedCardKeyRef.current === cardKey) return;

    activeRunIdRef.current++;
    judgeAbortRef.current?.abort();
    judgeAbortRef.current = null;
    setCheckingEngine(false);
    setLoadingDrill(true);
    setSolved(false);
    setFailedOutcome(false);
    setNextDueText(null);
    setLastMove(undefined);
    setReplayShapes(EMPTY_SHAPES);
    setGradeLabel(null);
    setFeedback(null);
    setHintsUsed(0);
    finishedRef.current = false;
    resolveReviewDrill(activeCard, targetRating)
      .then((resolved) => {
        if (cancelled) return;
        loadedCardKeyRef.current = cardKey;
        setDrill(resolved);
        setLoadingDrill(false);
        setFen(resolved.fen);
        setOrientation(new Chess(resolved.fen).turn() as Color);
        setLastMove(undefined);
        setReplayShapes(EMPTY_SHAPES);
        setActivePv(resolved.pvUci);
        setPvStep(0);
        setPliesProved(0);
        setWrongCount(0);
        setHintsUsed(0);
        setNudgeUsed(false);
        setEvalBaseline(undefined);
        setSolved(false);
        setFailedOutcome(false);
        setNextDueText(null);
        setGradeLabel(null);
        setFeedback(null);
        setSecondsLeft(repeatSecondsRef.current);
        setThinkLockLeft(thinkLockRef.current);
        setPlayedLineUci([]);
        setBranchContinuationPv([]);
        playedLineRef.current = [];
        branchContinuationRef.current = [];
        setReplayBranch('best');
        finishedRef.current = false;
      })
      .catch(() => {
        if (!cancelled) {
          setLoadingDrill(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeCard?.id, activeCard?.stage, activeCard?.card.reps, targetRating]);

  // Seed cache from precomputed variations & warm current drill in background
  useEffect(() => {
    if (!drill || solved) return;
    seedCacheFromPrecomputed(drill.fen, drill.precomputedLines, drill.precomputedBranches);
    if (drill.precomputedLines?.length && (drill.analysisDepth ?? 0) >= 15) return;

    const controller = new AbortController();
    void stockfish.warmPosition(drill.fen, {
      depth: 15,
      multiPv: 4,
      movetime: 1500,
      signal: controller.signal,
    });
    return () => {
      controller.abort();
    };
  }, [drill?.fen, solved]);

  useEffect(() => {
    if (!activeCard || !drill || loadingDrill || solved || thinkLockLeft <= 0) return;
    const id = window.setInterval(() => {
      setThinkLockLeft((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [activeCard?.id, drill, loadingDrill, solved, thinkLockLeft > 0]);

  useEffect(() => {
    if (!activeCard || !drill || loadingDrill || solved || checkingEngine || thinkLockLeft > 0) return;
    const id = window.setInterval(() => {
      setSecondsLeft((s) => {
        if (s <= 1) return 0;
        const next = s - 1;
        if (next <= 5) sfx.play('tick');
        return next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [activeCard?.id, drill, loadingDrill, solved, checkingEngine, thinkLockLeft > 0]);

  const finishCard = async (
    usedHints: number,
    failed = false,
    reason?: 'time' | 'strikes' | 'reveal'
  ) => {
    if (!activeCard || !drill || finishedRef.current) return;
    finishedRef.current = true;

    const currentPlayed = playedLineRef.current;
    const hasBranchDeviation =
      currentPlayed.length > 0 &&
      currentPlayed.some((uci, idx) => uci !== drill.pvUci[idx]);

    if (failed && hasBranchDeviation && branchContinuationRef.current.length === 0) {
      try {
        const c = new Chess(fen);
        if (!c.isGameOver()) {
          const contRes = await stockfish.analyze(fen, { depth: 14, multiPv: 1, movetime: 1000 });
          const contPv = contRes.lines[0]?.pv.slice(0, 6) ?? [];
          branchContinuationRef.current = contPv;
          setBranchContinuationPv(contPv);
        }
      } catch {
        // fallback cleanly to played prefix
      }
    }

    const plan = buildReplayBranches({
      bestPvUci: drill.pvUci,
      playedLineUci: currentPlayed,
      continuationPvUci: branchContinuationRef.current,
      failed,
    });
    setReplayBranch(plan.hasDeviation ? 'yours' : 'best');

    setSolved(true);
    setFailedOutcome(failed);

    if (reason === 'time') {
      sfx.play('wrong');
      setFeedback({ type: 'error', text: 'Time up · Step through the best moves below.' });
    } else if (reason === 'strikes') {
      setFeedback({ type: 'error', text: 'Out of tries · Step through the best moves below.' });
    }

    const totalHints = Math.max(usedHints, hintsUsed);
    const timeLimit = repeatSecondsRef.current;
    const timeTaken = Math.max(0, timeLimit - secondsLeft);
    const clean = !failed && wrongCount === 0 && totalHints === 0 && secondsLeft > 0;
    const wasLastDue = dueCards.length === 1 && dueCards[0]?.id === activeCard.id;

    const targetUserPlies = Math.max(1, Math.min(3, Math.ceil(drill.pvUci.length / 2)));
    const { updated, rating, sandbox } = await gradeAndAdvanceCard(
      activeCard,
      {
        solvedFirstTry: !failed && wrongCount === 0,
        hintsUsed: totalHints,
        failed,
        targetUserPlies,
        timeTakenSec: timeTaken,
        timeLimitSec: timeLimit,
      },
      drill.corpusId,
      { practiceAheadSandbox: isPracticeSandbox }
    );
    const ratingNames: Record<number, string> = {
      1: 'Retry soon',
      2: 'Hard',
      3: 'Good',
      4: 'Easy',
    };
    if (!failed) {
      sfx.play('solve');
    }
    setGradeLabel(
      sandbox
        ? 'Sandbox · schedule preserved'
        : `${ratingNames[rating] ?? 'Saved'} · Next: ${STAGE_LABEL[updated.stage]}`
    );
    setNextDueText(sandbox ? 'Unchanged' : formatNextDue(updated.due));
    const pillar = activeCard.cardKind === 'steelman_defense' ? 'conversionClock' : 'tacticalSpeed';
    await recordPillarEvidence(pillar, {
      solved: !failed,
      quality: failed ? 'fail' : clean ? 'perfect' : 'hard',
      source: 'srs',
      legacyDnaKey: activeCard.cardKind === 'steelman_defense' ? 'steelmanSurvival' : 'isomorphicTransfer',
      legacyDelta: failed || secondsLeft === 0 ? -10 : clean ? 18 : 6,
    });
    if (wasLastDue && !sandbox) {
      await incrementSessionsCompleted();
    }
    await onRefreshData();
  };

  // Hard flag at 0s
  useEffect(() => {
    if (activeCard && drill && !solved && secondsLeft === 0 && !finishedRef.current) {
      finishCard(2, true, 'time');
    }
  }, [secondsLeft, solved, activeCard?.id, drill]);

  const advanceNext = async () => {
    finishedRef.current = false;
    loadedCardKeyRef.current = null;
    if (dueCards.length === 0 && practiceEarly) {
      const nextIdx = earlyIdx + 1;
      setEarlyIdx(nextIdx);
      const nextCard = allCards[nextIdx % Math.max(1, allCards.length)];
      setPinnedCardId(nextCard?.id ?? null);
    } else {
      setPinnedCardId(null);
    }
    await onRefreshData();
  };

  const cardSwipe = useSwipe({
    onSwipeLeft: solved ? advanceNext : undefined,
    disabled: !solved,
  });

  const handleMove = async (from: string, to: string, promotion?: string) => {
    if (!drill || solved || checkingEngine || secondsLeft <= 0 || thinkLockLeft > 0) return;

    const runId = ++activeRunIdRef.current;
    judgeAbortRef.current?.abort();
    const controller = new AbortController();
    judgeAbortRef.current = controller;

    const targetUserPlies = Math.max(1, Math.min(3, Math.ceil(drill.pvUci.length / 2)));
    setCheckingEngine(true);
    try {
      const isSteelman = activeCard?.cardKind === 'steelman_defense';
      if (isSteelman) {
        const sRes = await judgeSteelmanMove({
          fen,
          from,
          to,
          promotion,
          sideToPlay: orientation,
          bestPvUci: activePv,
          steelmanPliesDone: pliesProved,
          onOriginalPv: pvStep === 0 || playedLineRef.current.length === 0,
          startFen: drill.fen,
          precomputedLines: drill.precomputedLines,
          precomputedBranches: drill.precomputedBranches,
          signal: controller.signal,
        });
        if (runId !== activeRunIdRef.current) return;
        if (sRes.outcome === 'illegal') {
          setSnapVersion((v) => v + 1);
          return;
        }
        if (sRes.outcome === 'engine_error') {
          setSnapVersion((v) => v + 1);
          setFeedback({ type: 'info', text: sRes.message });
          return;
        }
        if (sRes.outcome === 'wrong') {
          sfx.play('wrong');
          setSnapVersion((v) => v + 1);
          const nextWrong = wrongCount + 1;
          setWrongCount(nextWrong);
          if (nextWrong >= MAX_STRIKES) {
            await finishCard(2, true, 'strikes');
            return;
          }
          setFeedback({
            type: 'error',
            text: `${formatMove(sRes.move, { style: notationStyle })} drops ${sRes.dropPct.toFixed(0)}% (1 try left)`,
          });
          return;
        }
        playChessMoveSound(sRes.move, sRes.inCheck);
        setFen(sRes.nextFen);
        setLastMove(sRes.oppLastMove ?? sRes.lastMove);
        setFeedback(null);
        const stepMoves = [moveToUci(sRes.move)];
        if (sRes.oppMove) stepMoves.push(moveToUci(sRes.oppMove));
        const nextPlayed = [...playedLineRef.current, ...stepMoves];
        playedLineRef.current = nextPlayed;
        setPlayedLineUci(nextPlayed);

        if (sRes.outcome === 'solved') {
          if (sRes.oppMove) {
            if (replySoundTimerRef.current !== null) window.clearTimeout(replySoundTimerRef.current);
            replySoundTimerRef.current = window.setTimeout(
              () => playChessMoveSound(sRes.oppMove!, Boolean(sRes.oppInCheck)),
              110
            );
          }
          branchContinuationRef.current = [];
          setBranchContinuationPv([]);
          setPliesProved(sRes.userMovesSurvived);
          setFeedback({
            type: 'success',
            text: `Held (${formatMove(sRes.move, { style: notationStyle, inCheck: sRes.inCheck })})`,
          });
          await finishCard(hintsUsed, false);
          return;
        }
        if (replySoundTimerRef.current !== null) window.clearTimeout(replySoundTimerRef.current);
        replySoundTimerRef.current = window.setTimeout(
          () => playChessMoveSound(sRes.oppMove, sRes.oppInCheck),
          110
        );
        branchContinuationRef.current = sRes.nextContinuationPv;
        setBranchContinuationPv(sRes.nextContinuationPv);
        setPliesProved(sRes.nextSteelmanPlies);
        setFeedback({ type: 'info', text: 'Keep holding' });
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
        startFen: drill.fen,
        baseline: evalBaseline,
        canNudge: !nudgeUsed,
        precomputedLines: drill.precomputedLines,
        precomputedBranches: drill.precomputedBranches,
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
      if ('baseline' in res && res.baseline) {
        setEvalBaseline(res.baseline);
      }
      if (res.outcome === 'playable') {
        setSnapVersion((v) => v + 1);
        sfx.play('toggle');
        setNudgeUsed(true);
        setFeedback({
          type: 'info',
          text: formatNudgeFeedback(
            formatMove(res.move, { style: notationStyle }),
            res.reason
          ),
        });
        return;
      }
      if (res.outcome === 'wrong') {
        sfx.play('wrong');
        setSnapVersion((v) => v + 1);
        const nextWrong = wrongCount + 1;
        setWrongCount(nextWrong);
        if (nextWrong >= MAX_STRIKES) {
          await finishCard(2, true, 'strikes');
          return;
        }
        const detail = formatRejectReasonDetail(res.reason);
        setFeedback({
          type: 'error',
          text: `${formatMove(res.move, { style: notationStyle })} is wrong (1 try left)${detail ? ` · ${detail}` : ''}`,
        });
        return;
      }

      playChessMoveSound(res.move, res.inCheck);
      setFen(res.nextFen);
      setLastMove(res.oppLastMove ?? res.lastMove);
      setFeedback(null);
      const stepMoves = [moveToUci(res.move)];
      if (res.oppMove) stepMoves.push(moveToUci(res.oppMove));
      const nextPlayed = [...playedLineRef.current, ...stepMoves];
      playedLineRef.current = nextPlayed;
      setPlayedLineUci(nextPlayed);

      if (res.outcome === 'solved') {
        if (res.oppMove) {
          if (replySoundTimerRef.current !== null) window.clearTimeout(replySoundTimerRef.current);
          replySoundTimerRef.current = window.setTimeout(
            () => playChessMoveSound(res.oppMove!, Boolean(res.oppInCheck)),
            110
          );
        }
        branchContinuationRef.current = [];
        setBranchContinuationPv([]);
        setPliesProved((p) => p + 1);
        setFeedback({
          type: 'success',
          text: `Nice (${formatMove(res.move, { style: notationStyle, inCheck: res.inCheck })})`,
        });
        await finishCard(hintsUsed, false);
        return;
      }

      if (replySoundTimerRef.current !== null) window.clearTimeout(replySoundTimerRef.current);
      replySoundTimerRef.current = window.setTimeout(
        () => playChessMoveSound(res.oppMove, res.oppInCheck),
        110
      );
      const stdCont = res.nextActivePv.slice(res.nextPvStep, res.nextPvStep + 6);
      branchContinuationRef.current = stdCont;
      setBranchContinuationPv(stdCont);
      setPliesProved(res.nextPliesProved);
      setActivePv(res.nextActivePv);
      setPvStep(res.nextPvStep);
      setFeedback({
        type: 'info',
        text: 'Keep going',
      });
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

  const modeBar = hideModeBar ? (
    onBackToTrain ? (
      <div className="mb-4 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => {
            sfx.play('toggle');
            onBackToTrain();
          }}
          className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#18201c] px-3 text-xs font-medium text-[#b8c6bd] transition hover:bg-[#212c26] hover:text-[#e8ece6] cursor-pointer"
        >
          ← Train
        </button>
        <span className="font-mono text-xs text-[#85948b]">Tactics SRS</span>
      </div>
    ) : null
  ) : (
    <div className="mb-4 flex items-center justify-between gap-2">
      <div className="inline-flex rounded-full bg-[#18201c] p-1 text-xs">
        <button
          type="button"
          onClick={() => {
            if (repeatMode !== 'fsrs') sfx.play('toggle');
            setRepeatMode('fsrs');
          }}
          className={`rounded-full px-3.5 py-1.5 font-medium transition cursor-pointer ${
            repeatMode === 'fsrs'
              ? 'bg-[#7fb069] font-semibold text-[#111614]'
              : 'text-[#c5d1c9] hover:text-[#e8ece6]'
          }`}
        >
          Transfer
        </button>
        <button
          type="button"
          onClick={() => {
            if (repeatMode !== 'woodpecker') sfx.play('toggle');
            setRepeatMode('woodpecker');
          }}
          className={`rounded-full px-3.5 py-1.5 font-medium transition cursor-pointer ${
            repeatMode === 'woodpecker'
              ? 'bg-[#7fb069] font-semibold text-[#111614]'
              : 'text-[#c5d1c9] hover:text-[#e8ece6]'
          }`}
        >
          Sprint
        </button>
      </div>
    </div>
  );

  if (repeatMode === 'woodpecker') {
    return (
      <div>
        {modeBar}
        <WoodpeckerSprint
          moments={moments}
          woodpeckerSets={woodpeckerSets}
          targetRating={targetRating ?? 1400}
          onRefreshData={onRefreshData}
        />
      </div>
    );
  }

  if (allCards.length === 0) {
    return (
      <div>
        {modeBar}
        <div className="flex h-[58vh] flex-col items-center justify-center gap-4 text-center">
          <Layers className="h-8 w-8 text-[#85948b]" />
          <div className="text-base font-medium text-[#a8b5ac]">Nothing due yet</div>
          <button
            type="button"
            onClick={onGoToAutopsy}
            className="rounded-full bg-[#7fb069] px-5 py-2 text-xs font-semibold text-[#111614] hover:brightness-105 cursor-pointer"
          >
            Review
          </button>
        </div>
      </div>
    );
  }

  if (activeCard && (loadingDrill || !drill)) {
    return (
      <div>
        {modeBar}
        <div className="flex h-[58vh] flex-col items-center justify-center gap-3 text-center">
          <div className="h-2.5 w-2.5 rounded-full bg-[#7fb069] animate-ping" />
          <div className="text-xs text-[#a8b5ac]">Matching board...</div>
        </div>
      </div>
    );
  }

  if (!activeCard || !drill) {
    return (
      <div>
        {modeBar}
        <div className="flex h-[58vh] flex-col items-center justify-center gap-4 text-center">
          <Check className="h-8 w-8 text-[#7fb069]" />
          <div className="text-lg font-semibold text-[#e8ece6]">All caught up</div>
          {earliestFutureDue && (
            <div className="font-mono text-xs text-[#85948b]">
              Next {formatNextDue(earliestFutureDue, now)}
            </div>
          )}
          <div className="grid grid-cols-4 gap-2 text-center">
            {(
              [
                ['Exact', stageCounts.ANCHOR, '#d96b52'],
                ['B1', stageCounts.ISOMORPHIC_1, '#d4b483'],
                ['B2', stageCounts.ISOMORPHIC_2, '#85948b'],
                ['Done', stageCounts.MASTERED, '#7fb069'],
              ] as const
            ).map(([label, count, color]) => (
              <div
                key={label}
                className="kyoto-surface min-w-[70px] px-3 py-2"
                style={{ borderBottom: `2px solid ${color}` }}
              >
                <div className="font-mono text-base font-semibold text-[#e8ece6]">{count}</div>
                <div className="text-[10px] text-[#85948b]">{label}</div>
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={() => {
              setPracticeEarly(true);
              setPinnedCardId(allCards[0]?.id ?? null);
            }}
            className="rounded-full bg-[#212c26] px-5 py-2 text-xs font-semibold text-[#e8ece6] hover:bg-[#2a3730] cursor-pointer"
          >
            Practice ({allCards.length})
          </button>
        </div>
      </div>
    );
  }

  const triesLeft = Math.max(0, MAX_STRIKES - wrongCount);
  const transformBadge = TRANSFORM_BADGE[drill.transformApplied];
  const branchPlan = buildReplayBranches({
    bestPvUci: drill.pvUci,
    playedLineUci,
    continuationPvUci: branchContinuationPv,
    failed: failedOutcome,
  });
  const showingYourBranch = branchPlan.hasDeviation && replayBranch === 'yours';
  const activeReplayPv = showingYourBranch ? branchPlan.yourPvUci : branchPlan.bestPvUci;
  const activeReplayInitStep = showingYourBranch
    ? branchPlan.yourInitialStep
    : branchPlan.bestInitialStep;
  const activeReplayLabel = showingYourBranch ? 'Your line' : 'Best';

  return (
    <div className="space-y-4">
      {modeBar}

      <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
        <div className="flex w-full flex-col items-center">
          <ChessBoard
            fen={fen}
            orientation={orientation}
            mode={solved || checkingEngine || thinkLockLeft > 0 ? 'viewOnly' : 'play'}
            interactiveColor={orientation}
            lastMove={lastMove}
            shapes={solved ? replayShapes : EMPTY_SHAPES}
            onMove={handleMove}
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
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                      activeCard.cardKind === 'steelman_defense'
                        ? 'bg-[#d4b483]/20 text-[#d4b483]'
                        : activeCard.stage === 'ANCHOR'
                          ? 'bg-[#d96b52]/20 text-[#f08c75]'
                          : 'bg-[#7fb069]/20 text-[#9ad082]'
                    }`}
                  >
                    {activeCard.cardKind === 'steelman_defense'
                      ? 'Survival Defense'
                      : STAGE_LABEL[activeCard.stage]}
                  </span>
                  {isPracticeSandbox && (
                    <span className="rounded-full bg-[#212c26] px-2.5 py-0.5 text-[10px] font-medium text-[#d4b483]">
                      Sandbox · schedule preserved
                    </span>
                  )}
                  {solved && transformBadge && (
                    <span className="rounded-full bg-[#212c26] px-2.5 py-0.5 text-[10px] font-medium text-[#d4b483]">
                      {transformBadge}
                    </span>
                  )}
                  {solved && gradeLabel && (
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                        failedOutcome
                          ? 'bg-[#d96b52]/20 text-[#f08c75]'
                          : 'bg-[#7fb069]/20 text-[#9ad082]'
                      }`}
                    >
                      {gradeLabel}
                    </span>
                  )}
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <span
                    className={`h-2.5 w-2.5 rounded-full ring-1 ring-white/25 ${
                      orientation === 'w' ? 'bg-[#e8ece6]' : 'bg-[#111614]'
                    }`}
                  />
                  <span className="text-lg font-semibold text-[#e8ece6]">
                    {orientation === 'w' ? 'White' : 'Black'}
                  </span>
                  {solved && drill.rating && (
                    <span className="font-mono text-xs text-[#85948b]">~{drill.rating}</span>
                  )}
                </div>
                {(!blindLensMode || solved) && (
                  <div className="mt-0.5 text-xs text-[#a8b5ac]">{formatDrillTitle(drill.title)}</div>
                )}
              </div>

              <span
                className={`shrink-0 rounded-full px-3 py-1 font-mono text-xs font-semibold ${
                  secondsLeft <= 6
                    ? 'bg-[#d96b52]/20 text-[#f08c75]'
                    : 'bg-[#111614] text-[#7fb069]'
                }`}
              >
                {secondsLeft}s
              </span>
            </div>

            <div className="grid grid-cols-4 gap-1.5 text-center">
              {(
                [
                  ['Exact', stageCounts.ANCHOR, '#d96b52', 'Original position from your game'],
                  ['B1', stageCounts.ISOMORPHIC_1, '#d4b483', 'First transfer board'],
                  ['B2', stageCounts.ISOMORPHIC_2, '#85948b', 'Second transfer board'],
                  ['Done', stageCounts.MASTERED, '#7fb069', 'Mastered across transfers'],
                ] as const
              ).map(([label, count, color, tip]) => (
                <div
                  key={label}
                  title={tip}
                  className="kyoto-inset px-2 py-1.5"
                  style={{ borderBottom: `2px solid ${color}` }}
                >
                  <div className="font-mono text-sm font-semibold text-[#e8ece6]">{count}</div>
                  <div className="text-[10px] text-[#85948b]">{label}</div>
                </div>
              ))}
            </div>

            {!solved && (
              <div className="flex items-center justify-between text-xs text-[#a8b5ac]">
                <div className="flex items-center gap-1.5" title={`${triesLeft} tries left`}>
                  {Array.from({ length: MAX_STRIKES }).map((_, idx) => (
                    <span
                      key={idx}
                      className={`h-2.5 w-2.5 rounded-full transition ${
                        idx < triesLeft ? 'bg-[#7fb069]' : 'bg-[#2a3730]'
                      }`}
                    />
                  ))}
                  <span className="ml-1 font-mono">{triesLeft}</span>
                </div>
                <span className="font-mono text-[#85948b]">{activePool.length} due</span>
              </div>
            )}

            {!solved && thinkLockLeft > 0 && (
              <div className="flex items-center justify-between rounded-xl bg-[#d4b483]/15 px-3.5 py-2 text-xs text-[#d4b483]">
                <span className="flex items-center gap-1.5 font-medium">
                  <Lock className="h-3.5 w-3.5" />
                  Think Lock
                </span>
                <span className="font-mono font-semibold">{thinkLockLeft}s</span>
              </div>
            )}

            {!solved && feedback && (
              <div
                className={`rounded-xl px-3.5 py-2.5 text-xs font-medium ${
                  feedback.type === 'error'
                    ? 'bg-[#d96b52]/18 text-[#f08c75]'
                    : feedback.type === 'success'
                      ? 'bg-[#7fb069]/18 text-[#9ad082]'
                      : 'bg-[#d4b483]/15 text-[#d4b483]'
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

            {solved && (
              <div className="space-y-3">
                {branchPlan.hasDeviation && (
                  <div className="inline-flex rounded-full bg-[#111614] p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => {
                        sfx.play('toggle');
                        setReplayBranch('yours');
                      }}
                      className={`rounded-full px-3 py-1 font-medium transition cursor-pointer ${
                        replayBranch === 'yours'
                          ? 'bg-[#2a3730] text-[#e8ece6]'
                          : 'text-[#85948b] hover:text-[#e8ece6]'
                      }`}
                    >
                      Your line
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        sfx.play('toggle');
                        setReplayBranch('best');
                      }}
                      className={`rounded-full px-3 py-1 font-medium transition cursor-pointer ${
                        replayBranch === 'best'
                          ? 'bg-[#2a3730] text-[#e8ece6]'
                          : 'text-[#85948b] hover:text-[#e8ece6]'
                      }`}
                    >
                      Best
                    </button>
                  </div>
                )}

                <InteractiveLinePlayer
                  key={`${activeCard.id}-${showingYourBranch ? 'yours' : 'best'}-${activeReplayPv.join(',')}`}
                  baseFen={drill.fen}
                  pvUci={activeReplayPv}
                  initialStep={activeReplayInitStep}
                  label={activeReplayLabel}
                  tone={failedOutcome ? 'danger' : 'good'}
                  onStepChange={(step) => {
                    setFen(step.fen);
                    setLastMove(step.lastMove);
                    setReplayShapes(step.nextArrow ? [step.nextArrow] : EMPTY_SHAPES);
                  }}
                />
                {(drill.motifs.length > 0 || nextDueText) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <div className="flex flex-wrap gap-1.5">
                      {drill.motifs.slice(0, 3).map((m) => (
                        <span
                          key={m}
                          className="rounded-full bg-[#212c26] px-2.5 py-0.5 text-[#c5d1c9]"
                        >
                          {formatMotifLabel(m)}
                        </span>
                      ))}
                    </div>
                    {nextDueText && (
                      <span className="font-mono text-[#85948b]">Due {nextDueText}</span>
                    )}
                  </div>
                )}
              </div>
            )}

            {!solved && (
              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={() => {
                    sfx.play('toggle');
                    const nextH = Math.min(2, hintsUsed + 1);
                    setHintsUsed(nextH);
                    const causal = analyzeCausalDiff(drill.fen, null, drill.pvUci);
                    setFeedback({
                      type: 'info',
                      text: nextH === 1 ? causal.hint1 : causal.hint2,
                    });
                  }}
                  className="flex h-9 items-center gap-1.5 rounded-full bg-[#212c26] px-4 text-xs font-medium text-[#e8ece6] transition hover:bg-[#2a3730] cursor-pointer"
                >
                  <Lightbulb className="h-3.5 w-3.5 text-[#d4b483]" />
                  Hint
                </button>

                <HoldButton
                  label="Hold to reveal"
                  onConfirm={async () => {
                    setWrongCount(MAX_STRIKES);
                    setFeedback(null);
                    await finishCard(2, true, 'reveal');
                  }}
                />
              </div>
            )}
          </div>

          {solved && <SwipeNextPill onNext={advanceNext} />}
        </div>
      </div>
    </div>
  );
};
