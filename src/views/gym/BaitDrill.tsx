import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Move } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../../components/ChessBoard';
import { SwipeNextPill, SwipeVerdictRail } from '../../components/GestureControls';
import { InteractiveLinePlayer } from '../../components/InteractiveLinePlayer';
import { BAIT_DRILLS } from '../../data/tacticsCorpus';
import { updateSkillDna } from '../../db/database';
import {
  formatMove,
  formatUciMove,
  localizeChessText,
  useNotationStyle,
} from '../../engine/notation';
import { applyUciMove, oppositeColor } from '../../engine/physics';
import { judgeBaitRefutationMove } from '../../engine/puzzleJudge';
import { playChessMoveSound, sfx } from '../../engine/soundHaptics';
import { useSwipe } from '../../hooks/useGestures';
import type { BaitDrillItem, Color, SkillProfileRecord } from '../../types';

interface BaitDrillProps {
  profile: SkillProfileRecord;
  onRefreshData: () => Promise<void>;
}

const EMPTY_SHAPES: DrawShape[] = [];

function shuffleArray<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export const BaitDrill: React.FC<BaitDrillProps> = ({ profile, onRefreshData }) => {
  const notationStyle = useNotationStyle();
  const [shuffledBaits, setShuffledBaits] = useState<BaitDrillItem[]>(() =>
    shuffleArray(BAIT_DRILLS)
  );
  const [baitIdx, setBaitIdx] = useState(0);
  const bait: BaitDrillItem = shuffledBaits[baitIdx % shuffledBaits.length];

  const [baitPhase, setBaitPhase] = useState<'VERDICT' | 'PROVE_REFUTE' | 'DONE'>('VERDICT');
  const [baitFen, setBaitFen] = useState(bait.fen);
  const [baitLastMove, setBaitLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [baitReplayShapes, setBaitReplayShapes] = useState<DrawShape[]>(EMPTY_SHAPES);
  const [expectedPv, setExpectedPv] = useState<string[]>(bait.refutationPvUci);
  const [baitRefuteStep, setBaitRefuteStep] = useState(0);
  const [baitWrongCount, setBaitWrongCount] = useState(0);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const [snapVersion, setSnapVersion] = useState(0);
type BaitStatusState =
  | null
  | { kind: 'timeout' }
  | { kind: 'right_trap' }
  | { kind: 'real' }
  | { kind: 'wrong_verdict' }
  | { kind: 'out_of_tries' }
  | { kind: 'wrong_move'; move: Move }
  | { kind: 'refuted' }
  | { kind: 'continue'; move: Move; inCheck: boolean };
  const [baitStreak, setBaitStreak] = useState(0);
  const [boardOrientation, setBoardOrientation] = useState<Color>(
    () => new Chess(bait.fen).turn() as Color
  );
  const [baitTimeLeft, setBaitTimeLeft] = useState(profile.calibration.baitSeconds);
  const [baitStatusState, setBaitStatusState] = useState<BaitStatusState>(null);

  const finishedRef = useRef(false);
  const verdictLockedRef = useRef(false);
  const lastTickRef = useRef<number | null>(null);
  const replySoundTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (replySoundTimerRef.current !== null) {
        window.clearTimeout(replySoundTimerRef.current);
      }
    };
  }, []);

  // Pure countdown interval — paused while checking engine
  useEffect(() => {
    if (baitPhase === 'DONE' || checkingEngine) return;
    const id = window.setInterval(() => {
      setBaitTimeLeft((t) => (t <= 1 ? 0 : t - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [baitPhase, bait.id, checkingEngine]);

  // Audio ticks & timeout handling outside state updaters (StrictMode safe)
  useEffect(() => {
    if (baitPhase === 'DONE' || checkingEngine) return;

    if (baitTimeLeft > 0 && baitTimeLeft <= 3 && lastTickRef.current !== baitTimeLeft) {
      lastTickRef.current = baitTimeLeft;
      sfx.play('tick');
    }

    if (baitTimeLeft === 0 && !finishedRef.current) {
      finishedRef.current = true;
      verdictLockedRef.current = true;
      sfx.play('wrong');
      setBaitStreak(0);
      setBaitPhase('DONE');
      setBaitStatusState({ kind: 'timeout' });
      (async () => {
        await updateSkillDna('baitResistance', -10, false, 'Hope Chess');
        await onRefreshData();
      })();
    }
  }, [baitTimeLeft, baitPhase, bait.id, bait.explanation, checkingEngine]);

  const selectBaitDrill = (nextIdx: number) => {
    let deck = shuffledBaits;
    let idx = nextIdx;
    if (nextIdx >= deck.length) {
      deck = shuffleArray(BAIT_DRILLS);
      setShuffledBaits(deck);
      idx = 0;
    }
    const next = deck[idx];
    finishedRef.current = false;
    verdictLockedRef.current = false;
    lastTickRef.current = null;
    setBaitIdx(idx);
    setBaitPhase('VERDICT');
    setBaitFen(next.fen);
    setBoardOrientation(new Chess(next.fen).turn() as Color);
    setBaitLastMove(undefined);
    setBaitReplayShapes(EMPTY_SHAPES);
    setExpectedPv(next.refutationPvUci);
    setBaitRefuteStep(0);
    setBaitWrongCount(0);
    setCheckingEngine(false);
    setBaitTimeLeft(profile.calibration.baitSeconds);
    setBaitStatusState(null);
  };

  const handleBaitVerdict = async (claimSound: boolean) => {
    if (baitPhase !== 'VERDICT' || finishedRef.current || verdictLockedRef.current) return;
    verdictLockedRef.current = true;
    const turn = new Chess(bait.fen).turn() as Color;
    if (claimSound === bait.isSound) {
      if (!bait.isSound) {
        const sim = new Chess(bait.fen);
        const temptMv = applyUciMove(sim, bait.temptingUci);
        if (temptMv) playChessMoveSound(temptMv, sim.inCheck());
        lastTickRef.current = null;
        setBaitFen(sim.fen());
        setBoardOrientation(oppositeColor(turn));
        setBaitLastMove([
          bait.temptingUci.slice(0, 2) as Key,
          bait.temptingUci.slice(2, 4) as Key,
        ]);
        setExpectedPv(bait.refutationPvUci);
        setBaitRefuteStep(0);
        setBaitWrongCount(0);
        setBaitTimeLeft(profile.calibration.baitSeconds);
        setBaitPhase('PROVE_REFUTE');
        setBaitStatusState({ kind: 'right_trap' });
      } else {
        finishedRef.current = true;
        sfx.play('solve');
        setBaitStreak((s) => s + 1);
        setBaitPhase('DONE');
        setBaitStatusState({ kind: 'real' });
        await updateSkillDna('baitResistance', 18, true);
        await onRefreshData();
      }
    } else {
      finishedRef.current = true;
      sfx.play('wrong');
      setBaitStreak(0);
      setBaitPhase('DONE');
      setBaitStatusState({ kind: 'wrong_verdict' });
      await updateSkillDna('baitResistance', -12, false, 'Hope Chess');
      await onRefreshData();
    }
  };

  const handleBaitRefuteMove = async (from: string, to: string, promotion?: string) => {
    if (baitPhase !== 'PROVE_REFUTE' || checkingEngine || finishedRef.current) {
      setSnapVersion((v) => v + 1);
      return;
    }

    setCheckingEngine(true);
    try {
      const res = await judgeBaitRefutationMove({
        fen: baitFen,
        from,
        to,
        promotion,
        expectedPv,
        step: baitRefuteStep,
      });

      if (res.outcome === 'illegal') {
        setSnapVersion((v) => v + 1);
        return;
      }

      if (res.outcome === 'wrong') {
        sfx.play('wrong');
        setSnapVersion((v) => v + 1);
        const nextWrong = baitWrongCount + 1;
        setBaitWrongCount(nextWrong);
        await updateSkillDna('baitResistance', -6, false, 'Hope Chess');
        if (nextWrong >= 2) {
          finishedRef.current = true;
          setBaitStreak(0);
          setBaitPhase('DONE');
          setBaitStatusState({ kind: 'out_of_tries' });
        } else {
          setBaitStatusState({ kind: 'wrong_move', move: res.move });
        }
        await onRefreshData();
        return;
      }

      playChessMoveSound(res.move, res.inCheck);

      if (res.outcome === 'solved') {
        finishedRef.current = true;
        if (res.oppMove) {
          if (replySoundTimerRef.current !== null) window.clearTimeout(replySoundTimerRef.current);
          replySoundTimerRef.current = window.setTimeout(() => {
            playChessMoveSound(res.oppMove!, Boolean(res.oppInCheck));
            sfx.play('solve');
          }, 120);
        } else {
          window.setTimeout(() => sfx.play('solve'), 120);
        }
        setBaitStreak((s) => s + 1);
        setBaitFen(res.nextFen);
        setBaitLastMove(res.oppLastMove ?? res.lastMove);
        setBaitPhase('DONE');
        setBaitStatusState({ kind: 'refuted' });
        await updateSkillDna('baitResistance', 24, true);
        await onRefreshData();
        return;
      }

      if (replySoundTimerRef.current !== null) window.clearTimeout(replySoundTimerRef.current);
      replySoundTimerRef.current = window.setTimeout(
        () => playChessMoveSound(res.oppMove, res.oppInCheck),
        110
      );
      setBaitFen(res.nextFen);
      setBaitLastMove(res.oppLastMove);
      setExpectedPv(res.nextExpectedPv);
      setBaitRefuteStep(res.nextStep);
      setBaitStatusState({ kind: 'continue', move: res.move, inCheck: res.inCheck });
    } finally {
      setCheckingEngine(false);
    }
  };

  const baitSwipe = useSwipe({
    onSwipeLeft: () => {
      if (baitPhase === 'VERDICT') handleBaitVerdict(false);
      else if (baitPhase === 'DONE') selectBaitDrill(baitIdx + 1);
    },
    onSwipeRight: () => {
      if (baitPhase === 'VERDICT') handleBaitVerdict(true);
    },
    disabled: baitPhase === 'PROVE_REFUTE',
  });

  const baitArrow = useMemo<DrawShape[]>(
    () => [
      {
        orig: bait.temptingUci.slice(0, 2) as DrawShape['orig'],
        dest: bait.temptingUci.slice(2, 4) as DrawShape['dest'],
        brush: 'yellow',
      },
    ],
    [bait.temptingUci]
  );

  const baitTurn = useMemo(() => new Chess(bait.fen).turn() as Color, [bait.fen]);
  const temptingMoveLabel = useMemo(
    () => formatUciMove(bait.fen, bait.temptingUci, notationStyle),
    [bait.fen, bait.temptingUci, notationStyle]
  );
  const replayPv = useMemo(
    () => (bait.isSound ? bait.refutationPvUci : [bait.temptingUci, ...bait.refutationPvUci]),
    [bait.isSound, bait.temptingUci, bait.refutationPvUci]
  );
  const localizePv = useMemo(
    () =>
      bait.isSound
        ? bait.refutationPvUci.length > 0
          ? bait.refutationPvUci
          : [bait.temptingUci]
        : [bait.temptingUci, ...bait.refutationPvUci],
    [bait.isSound, bait.temptingUci, bait.refutationPvUci]
  );
  const displayTitle = useMemo(
    () => localizeChessText(bait.title, bait.fen, localizePv, notationStyle),
    [bait.title, bait.fen, localizePv, notationStyle]
  );
  const displayExplanation = useMemo(
    () => localizeChessText(bait.explanation, bait.fen, localizePv, notationStyle),
    [bait.explanation, bait.fen, localizePv, notationStyle]
  );

  const baitStatus = !baitStatusState
    ? null
    : baitStatusState.kind === 'timeout'
      ? displayExplanation
      : baitStatusState.kind === 'right_trap'
        ? 'Right — it is a trap! Play the punishing move.'
        : baitStatusState.kind === 'real'
          ? `Real move · ${displayExplanation}`
          : baitStatusState.kind === 'wrong_verdict'
            ? `Wrong · ${displayExplanation}`
            : baitStatusState.kind === 'out_of_tries'
              ? 'Out of tries · Step through how to punish it below.'
              : baitStatusState.kind === 'wrong_move'
                ? `${formatMove(baitStatusState.move, { style: notationStyle })} is wrong (1 try left)`
                : baitStatusState.kind === 'refuted'
                  ? `Punished! · ${displayExplanation}`
                  : `${formatMove(baitStatusState.move, { style: notationStyle, inCheck: baitStatusState.inCheck })} · finish line`;

  const baitStatusTone =
    baitStatusState?.kind === 'real' || baitStatusState?.kind === 'refuted'
      ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
      : baitStatusState?.kind === 'right_trap' || baitStatusState?.kind === 'continue'
        ? 'border-[#c8a15a]/35 bg-[#c8a15a]/12 text-[#ebd5a7]'
        : 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]';

  return (
    <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
      <div className="flex flex-col items-center">
        <ChessBoard
          fen={baitFen}
          orientation={boardOrientation}
          mode={baitPhase === 'PROVE_REFUTE' && !checkingEngine ? 'play' : 'viewOnly'}
          lastMove={baitPhase === 'VERDICT' ? undefined : baitLastMove}
          shapes={
            baitPhase === 'VERDICT'
              ? baitArrow
              : baitPhase === 'DONE'
                ? baitReplayShapes
                : EMPTY_SHAPES
          }
          onMove={handleBaitRefuteMove}
          boardSyncKey={snapVersion}
          sizeClass="w-full max-w-[540px]"
        />
      </div>

      <div
        {...baitSwipe.bind}
        className="salon-card swipe-surface flex flex-col justify-between gap-5 rounded-sm p-5 transition-transform duration-75"
        style={{
          transform: baitSwipe.dragX !== 0 ? `translateX(${baitSwipe.dragX * 0.2}px)` : undefined,
        }}
      >
        <div className="space-y-4">
          <div className="flex items-baseline justify-between gap-2 border-b border-[#c8a15a]/12 pb-3">
            <div>
              <span className="font-serif text-xl font-semibold text-[#f4ead8]">{displayTitle}</span>
              <div className="mt-1 flex items-center gap-2 text-xs text-[#9e8f7b]">
                <span>
                  {baitTurn === 'w' ? 'White' : 'Black'} plays{' '}
                  <strong className="font-mono text-[#dfbe7a]">{temptingMoveLabel}</strong> — trap or real?
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {baitStreak > 0 && (
                <span className="rounded-xs border border-[#4c8662]/40 bg-[#4c8662]/15 px-1.5 py-0.5 font-mono text-[10px] text-[#88c29d]">
                  {baitStreak}🔥
                </span>
              )}
              <span className="font-mono text-[11px] text-[#756756]">
                {baitIdx + 1}/{shuffledBaits.length}
              </span>
              <span className="rounded-sm border border-[#c8a15a]/35 bg-[#c8a15a]/12 px-2.5 py-0.5 font-mono text-xs font-semibold text-[#dfbe7a]">
                {baitTimeLeft}s
              </span>
            </div>
          </div>

          {baitPhase === 'VERDICT' && (
            <SwipeVerdictRail
              onSound={() => handleBaitVerdict(true)}
              onRefute={() => handleBaitVerdict(false)}
            />
          )}

          {checkingEngine && (
            <div className="flex items-center gap-2 text-xs text-[#dfbe7a]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#c8a15a] animate-ping" />
              Checking move...
            </div>
          )}

          {baitStatus && (
            <div className={`rounded-sm border px-3.5 py-2.5 text-xs ${baitStatusTone}`}>
              {baitStatus}
            </div>
          )}

          {baitPhase === 'DONE' && (
            <InteractiveLinePlayer
              baseFen={bait.fen}
              pvUci={replayPv}
              initialStep={bait.isSound ? 1 : 2}
              label={bait.isSound ? 'Why it works — step live' : 'How to punish it — step live'}
              tone={bait.isSound ? 'good' : 'danger'}
              onStepChange={(step) => {
                setBaitFen(step.fen);
                setBaitLastMove(step.lastMove);
                setBaitReplayShapes(step.nextArrow ? [step.nextArrow] : EMPTY_SHAPES);
              }}
            />
          )}
        </div>

        {baitPhase === 'DONE' && (
          <SwipeNextPill onNext={() => selectBaitDrill(baitIdx + 1)} />
        )}
      </div>
    </div>
  );
};
