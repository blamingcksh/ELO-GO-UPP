import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Check, Layers, Lightbulb, Lock } from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../components/ChessBoard';
import { HoldButton, SwipeNextPill } from '../components/GestureControls';
import { InteractiveLinePlayer } from '../components/InteractiveLinePlayer';
import { incrementSessionsCompleted, updateSkillDna } from '../db/database';
import {
  formatNextDue,
  gradeAndAdvanceCard,
  resolveReviewDrill,
  type ResolvedFsrsDrill,
} from '../engine/fsrsManager';
import {
  formatDrillTitle,
  formatMotifLabel,
  formatMove,
  useNotationStyle,
} from '../engine/notation';
import { analyzeCausalDiff, moveToUci } from '../engine/physics';
import {
  buildReplayBranches,
  formatNudgeFeedback,
  formatRejectReasonDetail,
  judgeStandardPuzzleMove,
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
  onRefreshData,
  onGoToAutopsy,
}) => {
  const [repeatMode, setRepeatMode] = useState<'fsrs' | 'woodpecker'>('fsrs');
  const notationStyle = useNotationStyle();
  const [practiceEarly, setPracticeEarly] = useState(false);
  const [earlyIdx, setEarlyIdx] = useState(0);
  const [pinnedCardId, setPinnedCardId] = useState<string | null>(null);
  const now = nowProp ?? Date.now();
  const dueCards = useMemo(() => allCards.filter((c) => c.due <= now), [allCards, now]);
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
  const repeatSecondsRef = useRef(repeatSeconds);
  repeatSecondsRef.current = repeatSeconds;
  const thinkLockRef = useRef(thinkLockSeconds);
  thinkLockRef.current = thinkLockSeconds;

  useEffect(() => {
    return () => {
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
          const contRes = await stockfish.analyze(fen, { depth: 10, multiPv: 1, movetime: 120 });
          const contPv = contRes.lines[0]?.pv.slice(0, 4) ?? [];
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

    const { updated, rating } = await gradeAndAdvanceCard(
      activeCard,
      {
        solvedFirstTry: !failed && wrongCount === 0,
        hintsUsed: failed ? 2 : totalHints,
        timeTakenSec: timeTaken,
        timeLimitSec: timeLimit,
      },
      drill.corpusId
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
    setGradeLabel(`${ratingNames[rating] ?? 'Saved'} · Next: ${STAGE_LABEL[updated.stage]}`);
    setNextDueText(formatNextDue(updated.due));
    await updateSkillDna(
      'isomorphicTransfer',
      failed || secondsLeft === 0 ? -10 : clean ? 18 : 6,
      !failed
    );
    if (wasLastDue) {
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

    const targetUserPlies = Math.max(1, Math.min(3, Math.ceil(drill.pvUci.length / 2)));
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
        startFen: drill.fen,
        baseline: evalBaseline,
        canNudge: !nudgeUsed,
      });

      if (res.outcome === 'illegal') {
        setSnapVersion((v) => v + 1);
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
      const stdCont = res.nextActivePv.slice(res.nextPvStep, res.nextPvStep + 4);
      branchContinuationRef.current = stdCont;
      setBranchContinuationPv(stdCont);
      setPliesProved(res.nextPliesProved);
      setActivePv(res.nextActivePv);
      setPvStep(res.nextPvStep);
      setFeedback({
        type: 'info',
        text: `${formatMove(res.move, { style: notationStyle, inCheck: res.inCheck })} · keep going`,
      });
    } finally {
      setCheckingEngine(false);
    }
  };

  const modeBar = (
    <div className="mb-4 flex items-center justify-between gap-2">
      <div className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#16110d] p-0.5 text-xs">
        <button
          type="button"
          onClick={() => {
            if (repeatMode !== 'fsrs') sfx.play('toggle');
            setRepeatMode('fsrs');
          }}
          className={`rounded-xs px-3 py-1 font-medium transition cursor-pointer ${
            repeatMode === 'fsrs'
              ? 'bg-[#2a2018] text-[#f4ead8]'
              : 'text-[#8c7b67] hover:text-[#dfd2bc]'
          }`}
        >
          FSRS Transfer
        </button>
        <button
          type="button"
          onClick={() => {
            if (repeatMode !== 'woodpecker') sfx.play('toggle');
            setRepeatMode('woodpecker');
          }}
          className={`rounded-xs px-3 py-1 font-medium transition cursor-pointer ${
            repeatMode === 'woodpecker'
              ? 'bg-[#2a2018] text-[#dfbe7a]'
              : 'text-[#8c7b67] hover:text-[#dfd2bc]'
          }`}
        >
          Woodpecker Sprint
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
          <Layers className="h-8 w-8 text-[#756756]" />
          <div className="font-serif text-lg italic text-[#9e8f7b]">Nothing to repeat yet</div>
          <button
            type="button"
            onClick={onGoToAutopsy}
            className="rounded-sm bg-[#c8a15a] px-4 py-2 text-xs font-semibold text-[#140f0b] hover:bg-[#d9b672] cursor-pointer"
          >
            Open Review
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
          <div className="h-2.5 w-2.5 rounded-full bg-[#c8a15a] animate-ping" />
          <div className="text-xs text-[#9e8f7b]">Finding matching puzzle board...</div>
        </div>
      </div>
    );
  }

  if (!activeCard || !drill) {
    return (
      <div>
        {modeBar}
        <div className="flex h-[58vh] flex-col items-center justify-center gap-4 text-center">
          <Check className="h-8 w-8 text-[#69a37e]" />
          <div className="font-serif text-xl italic text-[#d4c4ac]">All caught up</div>
          {earliestFutureDue && (
            <div className="font-mono text-xs text-[#8a7a67]">
              Next card due {formatNextDue(earliestFutureDue, now)}
            </div>
          )}
          <div className="flex flex-wrap justify-center gap-2 text-[11px] text-[#9e8f7b]">
            <span className="salon-inset rounded-sm px-2.5 py-1">Exact: {stageCounts.ANCHOR}</span>
            <span className="salon-inset rounded-sm px-2.5 py-1">Board 1: {stageCounts.ISOMORPHIC_1}</span>
            <span className="salon-inset rounded-sm px-2.5 py-1">Board 2: {stageCounts.ISOMORPHIC_2}</span>
            <span className="salon-inset rounded-sm px-2.5 py-1">Mastered: {stageCounts.MASTERED}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setPracticeEarly(true);
              setPinnedCardId(allCards[0]?.id ?? null);
            }}
            className="rounded-sm border border-[#c8a15a]/30 bg-[#1b1511] px-4 py-2 text-xs font-medium text-[#dfbe7a] hover:border-[#c8a15a] cursor-pointer"
          >
            Practice early ({allCards.length})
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
  const activeReplayLabel = showingYourBranch
    ? failedOutcome
      ? `${gradeLabel ? `${gradeLabel} · ` : ''}Your line`
      : `${gradeLabel ? `${gradeLabel} · ` : ''}Your winning line`
    : gradeLabel ?? 'Best moves — step live';

  return (
    <div className="space-y-4">
      {modeBar}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <span
            className={`rounded-sm border px-2.5 py-0.5 text-xs font-medium tracking-wide ${
              activeCard.stage === 'ANCHOR'
                ? 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]'
                : 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
            }`}
          >
            {STAGE_LABEL[activeCard.stage]}
          </span>
          <span className="text-xs text-[#8a7a67]">
            {activeCard.stage === 'ANCHOR' ? 'From your game' : 'Same tactic · Different board'}
          </span>
          {solved && transformBadge && (
            <span className="rounded-xs border border-[#c8a15a]/30 bg-[#c8a15a]/10 px-2 py-0.5 text-[10px] font-medium text-[#dfbe7a]">
              {transformBadge}
            </span>
          )}
        </div>

        <div className="flex items-center gap-3">
          <span className="hidden sm:inline font-mono text-[10px] text-[#756756]">
            E:{stageCounts.ANCHOR} · B1:{stageCounts.ISOMORPHIC_1} · B2:{stageCounts.ISOMORPHIC_2} · M:{stageCounts.MASTERED}
          </span>
          <div className="flex items-center gap-1" title={`${triesLeft} tries left`}>
            {Array.from({ length: MAX_STRIKES }).map((_, idx) => (
              <span
                key={idx}
                className={`h-2 w-2 rounded-full transition ${
                  idx < triesLeft ? 'bg-[#c8a15a]' : 'bg-[#a6342f]/40'
                }`}
              />
            ))}
          </div>
          <span className="font-mono text-xs text-[#8a7a67]">{activePool.length}</span>
          <span
            className={`rounded-sm border px-3 py-0.5 font-mono text-xs font-semibold ${
              secondsLeft <= 6
                ? 'border-[#a6342f]/60 bg-[#a6342f]/20 text-[#e58982]'
                : 'border-[#c8a15a]/25 bg-[#1b1511] text-[#dfbe7a]'
            }`}
          >
            {secondsLeft}s
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
        <div className="flex flex-col items-center">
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
          className="salon-card swipe-surface flex flex-col justify-between gap-5 rounded-sm p-5 transition-transform duration-75"
          style={{
            transform: cardSwipe.dragX < 0 ? `translateX(${cardSwipe.dragX * 0.25}px)` : undefined,
          }}
        >
          <div className="space-y-4">
            <div className="flex items-baseline justify-between gap-2 border-b border-[#c8a15a]/12 pb-3">
              <div>
                <div className="font-serif text-xl font-semibold text-[#f4ead8]">
                  {orientation === 'w' ? 'White to move' : 'Black to move'}
                </div>
                <div className="mt-1 text-xs text-[#9e8f7b]">
                  {blindLensMode && !solved ? 'Find the best move' : formatDrillTitle(drill.title)}
                </div>
              </div>
              {solved && drill.rating && (
                <span className="shrink-0 font-mono text-xs text-[#8a7a67]">
                  ~{drill.rating}
                </span>
              )}
            </div>

            {!solved && thinkLockLeft > 0 && (
              <div className="flex items-center justify-between gap-2 rounded-sm border border-[#c8a15a]/35 bg-[#c8a15a]/12 px-3.5 py-2.5 text-xs text-[#ebd5a7]">
                <span className="flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 text-[#dfbe7a]" />
                  Think Lock ({thinkLockLeft}s) · Calculate before moving
                </span>
                <span className="font-mono font-semibold text-[#dfbe7a]">{thinkLockLeft}s</span>
              </div>
            )}

            {feedback && (
              <div
                className={`rounded-sm border px-3.5 py-2.5 text-xs ${
                  feedback.type === 'error'
                    ? 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]'
                    : feedback.type === 'success'
                      ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                      : 'border-[#c8a15a]/30 bg-[#c8a15a]/10 text-[#ebd5a7]'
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

            {solved && (
              <div className="space-y-3">
                {branchPlan.hasDeviation && (
                  <div className="flex items-center justify-between gap-2">
                    <div className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#120e0b] p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => {
                          sfx.play('toggle');
                          setReplayBranch('yours');
                        }}
                        className={`rounded-xs px-2.5 py-1 font-medium transition cursor-pointer ${
                          replayBranch === 'yours'
                            ? 'bg-[#2a2018] text-[#dfbe7a]'
                            : 'text-[#8a7a67] hover:text-[#dfd2bc]'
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
                        className={`rounded-xs px-2.5 py-1 font-medium transition cursor-pointer ${
                          replayBranch === 'best'
                            ? 'bg-[#2a2018] text-[#dfbe7a]'
                            : 'text-[#8a7a67] hover:text-[#dfd2bc]'
                        }`}
                      >
                        Engine best
                      </button>
                    </div>
                    <span className="text-[10px] text-[#756756]">Alternate line played</span>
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
                          className="rounded-xs border border-[#c8a15a]/20 bg-[#140f0b] px-2 py-0.5 text-[#b7a690]"
                        >
                          {formatMotifLabel(m)}
                        </span>
                      ))}
                    </div>
                    {nextDueText && (
                      <span className="font-mono text-[#8a7a67]">Due {nextDueText}</span>
                    )}
                  </div>
                )}
              </div>
            )}

            {!solved && (
              <div className="flex items-center justify-between pt-2">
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
                  title="Get a clue"
                  className="flex h-9 w-9 items-center justify-center rounded-sm border border-[#c8a15a]/25 bg-[#140f0b]/70 text-[#dfbe7a] transition hover:border-[#c8a15a]/60 cursor-pointer"
                >
                  <Lightbulb className="h-4 w-4" />
                </button>

                <HoldButton
                  label="Hold for answer"
                  onConfirm={async () => {
                    setWrongCount(MAX_STRIKES);
                    setFeedback({
                      type: 'info',
                      text: 'Answer shown — step through the moves live on the board.',
                    });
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
