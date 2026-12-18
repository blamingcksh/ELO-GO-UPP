import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Check, Layers } from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../components/ChessBoard';
import { HoldButton, SwipeNextPill } from '../components/GestureControls';
import { InteractiveLinePlayer } from '../components/InteractiveLinePlayer';
import { incrementSessionsCompleted, updateSkillDna } from '../db/database';
import {
  gradeAndAdvanceCard,
  resolveReviewDrill,
  type ResolvedFsrsDrill,
} from '../engine/fsrsManager';
import { judgeStandardPuzzleMove } from '../engine/puzzleJudge';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';
import { useSwipe } from '../hooks/useGestures';
import type { Color, FsrsCardRecord, FsrsStage } from '../types';

interface IsomorphicQueueProps {
  allCards: FsrsCardRecord[];
  now?: number;
  blindLensMode?: boolean;
  onRefreshData: () => Promise<void>;
  onGoToAutopsy: () => void;
}

const TIME_LIMIT = 25;
const MAX_STRIKES = 2;
const EMPTY_SHAPES: DrawShape[] = [];

const STAGE_LABEL: Record<FsrsStage, string> = {
  ANCHOR: 'Exact Game',
  ISOMORPHIC_1: 'New Board 1',
  ISOMORPHIC_2: 'New Board 2',
  MASTERED: 'Mastered',
};

export const IsomorphicQueue: React.FC<IsomorphicQueueProps> = ({
  allCards,
  now: nowProp,
  blindLensMode = true,
  onRefreshData,
  onGoToAutopsy,
}) => {
  const [practiceEarly, setPracticeEarly] = useState(false);
  const [earlyIdx, setEarlyIdx] = useState(0);
  const [pinnedCardId, setPinnedCardId] = useState<string | null>(null);
  const now = nowProp ?? Date.now();
  const dueCards = useMemo(() => allCards.filter((c) => c.due <= now), [allCards, now]);
  const activePool = dueCards.length > 0 ? dueCards : practiceEarly ? allCards : [];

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
  const [fen, setFen] = useState<string>(new Chess().fen());
  const [orientation, setOrientation] = useState<Color>('w');
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [replayShapes, setReplayShapes] = useState<DrawShape[]>(EMPTY_SHAPES);
  const [activePv, setActivePv] = useState<string[]>([]);
  const [pvStep, setPvStep] = useState(0);
  const [pliesProved, setPliesProved] = useState(0);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const [wrongCount, setWrongCount] = useState(0);
  const [solved, setSolved] = useState(false);
  const [gradeLabel, setGradeLabel] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(TIME_LIMIT);
  const finishedRef = useRef(false);
  const loadedCardKeyRef = useRef<string | null>(null);
  const replySoundTimerRef = useRef<number | null>(null);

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
      setDrill(null);
      return;
    }
    const cardKey = `${activeCard.id}|${activeCard.stage}|${activeCard.card.reps}`;
    // Don't reload while the user is looking at the solved replay of this exact card
    if (finishedRef.current && loadedCardKeyRef.current?.startsWith(`${activeCard.id}|`)) {
      return;
    }
    if (loadedCardKeyRef.current === cardKey) return;
    loadedCardKeyRef.current = cardKey;

    setSolved(false);
    setLastMove(undefined);
    setReplayShapes(EMPTY_SHAPES);
    setGradeLabel(null);
    setFeedback(null);
    finishedRef.current = false;
    resolveReviewDrill(activeCard).then((resolved) => {
      if (cancelled) return;
      setDrill(resolved);
      setFen(resolved.fen);
      setOrientation(new Chess(resolved.fen).turn() as Color);
      setLastMove(undefined);
      setReplayShapes(EMPTY_SHAPES);
      setActivePv(resolved.pvUci);
      setPvStep(0);
      setPliesProved(0);
      setWrongCount(0);
      setSolved(false);
      setGradeLabel(null);
      setFeedback(null);
      setSecondsLeft(TIME_LIMIT);
      finishedRef.current = false;
    });
    return () => {
      cancelled = true;
    };
  }, [activeCard?.id, activeCard?.stage, activeCard?.card.reps]);

  useEffect(() => {
    if (!activeCard || solved) return;
    const id = window.setInterval(() => {
      setSecondsLeft((s) => {
        if (s <= 1) return 0;
        const next = s - 1;
        if (next <= 5) sfx.play('tick');
        return next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [activeCard?.id, solved]);

  const finishCard = async (
    hintsUsed: number,
    failed = false,
    reason?: 'time' | 'strikes' | 'reveal'
  ) => {
    if (!activeCard || !drill || finishedRef.current) return;
    finishedRef.current = true;
    setSolved(true);

    if (reason === 'time') {
      sfx.play('wrong');
      setFeedback('Time up · Step through the best moves below.');
    } else if (reason === 'strikes') {
      setFeedback('Out of tries · Step through the best moves below.');
    }

    const timeTaken = TIME_LIMIT - secondsLeft;
    const clean = !failed && wrongCount === 0 && secondsLeft > 0;
    const wasLastDue = dueCards.length === 1 && dueCards[0]?.id === activeCard.id;

    const { updated, rating } = await gradeAndAdvanceCard(
      activeCard,
      {
        solvedFirstTry: clean,
        hintsUsed: failed ? 2 : hintsUsed,
        timeTakenSec: timeTaken,
        timeLimitSec: TIME_LIMIT,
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
    if (!drill || solved || checkingEngine || secondsLeft <= 0) return;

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
      });

      if (res.outcome === 'illegal') return;
      if (res.outcome === 'wrong') {
        sfx.play('wrong');
        const nextWrong = wrongCount + 1;
        setWrongCount(nextWrong);
        if (nextWrong >= MAX_STRIKES) {
          await finishCard(2, true, 'strikes');
          return;
        }
        setFeedback(`${res.moveSan} is wrong (1 try left)`);
        return;
      }

      playChessMoveSound(res.move, res.inCheck);
      setFen(res.nextFen);
      setLastMove(res.oppLastMove ?? res.lastMove);
      setFeedback(null);

      if (res.outcome === 'solved') {
        if (res.oppMove) {
          if (replySoundTimerRef.current !== null) window.clearTimeout(replySoundTimerRef.current);
          replySoundTimerRef.current = window.setTimeout(
            () => playChessMoveSound(res.oppMove!, Boolean(res.oppInCheck)),
            110
          );
        }
        setPliesProved((p) => p + 1);
        await finishCard(0, false);
        return;
      }

      if (replySoundTimerRef.current !== null) window.clearTimeout(replySoundTimerRef.current);
      replySoundTimerRef.current = window.setTimeout(
        () => playChessMoveSound(res.oppMove, res.oppInCheck),
        110
      );
      setPliesProved(res.nextPliesProved);
      setActivePv(res.nextActivePv);
      setPvStep(res.nextPvStep);
      setFeedback(`${res.move.san} · keep going`);
    } finally {
      setCheckingEngine(false);
    }
  };

  if (allCards.length === 0) {
    return (
      <div className="flex h-[65vh] flex-col items-center justify-center gap-4 text-center">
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
    );
  }

  if (!activeCard || !drill) {
    return (
      <div className="flex h-[65vh] flex-col items-center justify-center gap-4 text-center">
        <Check className="h-8 w-8 text-[#69a37e]" />
        <div className="font-serif text-lg italic text-[#d4c4ac]">All caught up</div>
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
    );
  }

  const triesLeft = Math.max(0, MAX_STRIKES - wrongCount);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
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
        </div>

        <div className="flex items-center gap-3">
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
            mode={solved ? 'viewOnly' : 'play'}
            interactiveColor={orientation}
            lastMove={lastMove}
            shapes={solved ? replayShapes : EMPTY_SHAPES}
            onMove={handleMove}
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
            <div className="border-b border-[#c8a15a]/12 pb-3">
              <div className="font-serif text-xl font-semibold text-[#f4ead8]">
                {orientation === 'w' ? 'White to move' : 'Black to move'}
              </div>
              <div className="mt-1 text-xs text-[#9e8f7b]">
                {blindLensMode && !solved ? 'Find the best move' : drill.title}
              </div>
            </div>

            {feedback && (
              <div
                className={`rounded-sm border px-3.5 py-2.5 text-xs ${
                  feedback.includes('Time up') ||
                  feedback.includes('Out of tries') ||
                  feedback.includes('wrong')
                    ? 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]'
                    : 'border-[#c8a15a]/30 bg-[#c8a15a]/10 text-[#ebd5a7]'
                }`}
              >
                {feedback}
              </div>
            )}

            {checkingEngine && (
              <div className="flex items-center gap-2 text-xs text-[#dfbe7a]">
                <span className="h-1.5 w-1.5 rounded-full bg-[#c8a15a] animate-ping" />
                Checking move...
              </div>
            )}

            {solved && (
              <InteractiveLinePlayer
                baseFen={drill.fen}
                pvUci={drill.pvUci}
                initialStep={wrongCount > 0 || secondsLeft === 0 ? 1 : drill.pvUci.length}
                label={gradeLabel ?? 'Best moves — step live'}
                tone={wrongCount >= MAX_STRIKES || secondsLeft === 0 ? 'danger' : 'good'}
                onStepChange={(step) => {
                  setFen(step.fen);
                  setLastMove(step.lastMove);
                  setReplayShapes(step.nextArrow ? [step.nextArrow] : EMPTY_SHAPES);
                }}
              />
            )}

            {!solved && (
              <div className="flex justify-end pt-2">
                <HoldButton
                  label="Hold for answer"
                  onConfirm={async () => {
                    setWrongCount(MAX_STRIKES);
                    setFeedback('Answer shown — step through the moves live on the board.');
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
