import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Crosshair, Eye, EyeOff, Lightbulb, Lock, Unlock } from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../components/ChessBoard';
import { HoldButton, SwipeNextPill } from '../components/GestureControls';
import { InteractiveLinePlayer } from '../components/InteractiveLinePlayer';
import { db, recordFailureModeTag, updateCalibration, updateSkillDna } from '../db/database';
import { queueMomentToFsrs } from '../engine/fsrsManager';
import { applyUciMove, moveToUci } from '../engine/physics';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';
import { stockfish, winProbForColor } from '../engine/stockfish';
import { useSwipe } from '../hooks/useGestures';
import type {
  AutopsyLens,
  FailureMode,
  MomentRecord,
  SkillProfileRecord,
} from '../types';

interface AutopsyArenaProps {
  moments: MomentRecord[];
  profile: SkillProfileRecord;
  onRefreshData: () => Promise<void>;
  onGoToCommandDeck: () => void;
}

const MAX_STRIKES = 2;

const FAILURE_MODE_LABELS: Array<{ key: FailureMode; label: string }> = [
  { key: 'Tunnel Vision', label: 'Missed Threat' },
  { key: 'Horizon Cut-off', label: 'Stopped Early' },
  { key: 'Hope Chess', label: 'Bad Guess' },
  { key: 'Missed Gift', label: 'Missed Win' },
  { key: 'Initiative Drop', label: 'Too Slow' },
  { key: 'Phantom Fear', label: 'Fake Fear' },
];

const LENS_PILL: Record<AutopsyLens, { label: string; tone: string; isOppMistake: boolean }> = {
  ROLE_REVERSAL: {
    label: 'Punish Yourself',
    tone: 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]',
    isOppMistake: false,
  },
  MISSED_PUNISHMENT: {
    label: 'Missed Win',
    tone: 'border-[#c8a15a]/45 bg-[#c8a15a]/15 text-[#dfbe7a]',
    isOppMistake: true,
  },
  STEELMAN_DUEL: {
    label: 'Tough Reply',
    tone: 'border-[#9a7861]/45 bg-[#9a7861]/15 text-[#e0c8b4]',
    isOppMistake: true,
  },
  INITIATIVE_DROP: {
    label: 'Keep Attacking',
    tone: 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]',
    isOppMistake: false,
  },
  QUIET_IMPROVEMENT: {
    label: 'Quiet Position',
    tone: 'border-[#5c9470]/45 bg-[#5c9470]/15 text-[#88c29d]',
    isOppMistake: false,
  },
};

function plainSummary(m: MomentRecord): string {
  // Clean up any legacy jargon stored in older IndexedDB rows
  return m.causalSummary
    .replace(/Steelman mode replaced it with Stockfish's sharpest test/gi, 'What if they played')
    .replace(/Hold\/counterattack for 6 plies\.?/gi, 'Survive 3 moves.')
    .replace(/surrendered attacking momentum/gi, 'was too slow')
    .replace(/Execute the kill\.?/gi, 'Find the winning move.');
}

export const AutopsyArena: React.FC<AutopsyArenaProps> = ({
  moments,
  profile,
  onRefreshData,
  onGoToCommandDeck,
}) => {
  const pending = useMemo(() => moments.filter((m) => !m.solved), [moments]);
  const [activeMomentId, setActiveMomentId] = useState<string | null>(
    () => pending[0]?.id ?? moments[0]?.id ?? null
  );

  useEffect(() => {
    if (!activeMomentId || !moments.some((m) => m.id === activeMomentId)) {
      setActiveMomentId(pending[0]?.id ?? moments[0]?.id ?? null);
    }
  }, [activeMomentId, moments, pending]);

  const current = useMemo(
    () => moments.find((m) => m.id === activeMomentId) ?? pending[0] ?? moments[0] ?? null,
    [moments, activeMomentId, pending]
  );

  const [fen, setFen] = useState<string>(current?.fen ?? new Chess().fen());
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [replayShapes, setReplayShapes] = useState<DrawShape[]>([]);
  const [activePv, setActivePv] = useState<string[]>(current?.bestPvUci ?? []);
  const [pvStep, setPvStep] = useState(0);
  const [pliesProved, setPliesProved] = useState(0);
  const [steelmanPliesDone, setSteelmanPliesDone] = useState(0);
  const [diagnosticDone, setDiagnosticDone] = useState(false);
  const [diagnosticSolvedByClick, setDiagnosticSolvedByClick] = useState(false);
  const [confirmedDiagSquares, setConfirmedDiagSquares] = useState<string[]>([]);
  const [diagMessage, setDiagMessage] = useState<string | null>(null);

  const [hintsUsed, setHintsUsed] = useState(0);
  const [wrongAttempts, setWrongAttempts] = useState(0);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'info' | 'success'; text: string } | null>(null);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const [solvedState, setSolvedState] = useState(false);
  const [failedOutcome, setFailedOutcome] = useState(false);
  const [selectedFailureMode, setSelectedFailureMode] = useState<FailureMode | undefined>(undefined);

  const blindLensMode = profile.calibration.blindLensMode ?? true;
  const thinkLockSetting = profile.calibration.thinkLockSeconds ?? 0;

  const timeLimit = profile.calibration.autopsySeconds;
  const [secondsLeft, setSecondsLeft] = useState(timeLimit);
  const [thinkLockLeft, setThinkLockLeft] = useState(() =>
    current?.solved ? 0 : thinkLockSetting
  );
  const flaggedRef = useRef(false);

  useEffect(() => {
    if (!current) return;
    setFen(current.fen);
    setLastMove(undefined);
    setReplayShapes([]);
    setActivePv(current.bestPvUci);
    setPvStep(0);
    setPliesProved(0);
    setSteelmanPliesDone(0);
    setDiagnosticDone(current.diagnosticTargetSquares.length === 0);
    setDiagnosticSolvedByClick(false);
    setConfirmedDiagSquares([]);
    setDiagMessage(null);
    setHintsUsed(0);
    setWrongAttempts(0);
    setFeedback(null);
    setSolvedState(current.solved);
    setFailedOutcome(false);
    setSelectedFailureMode(current.failureMode);
    setSecondsLeft(timeLimit);
    setThinkLockLeft(current.solved ? 0 : thinkLockSetting);
    flaggedRef.current = current.solved;
  }, [current?.id, timeLimit, thinkLockSetting]);

  useEffect(() => {
    if (!current || solvedState || thinkLockLeft <= 0) return;
    const id = window.setInterval(() => {
      setThinkLockLeft((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [current?.id, solvedState, thinkLockLeft > 0]);

  useEffect(() => {
    if (!current || solvedState || thinkLockLeft > 0) return;
    const id = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) return 0;
        const next = prev - 1;
        if (next <= 5) sfx.play('tick');
        return next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [current?.id, solvedState, thinkLockLeft > 0]);

  const finalizeSolve = async (failed = false, reason?: 'time' | 'strikes' | 'reveal') => {
    if (!current || flaggedRef.current) return;
    flaggedRef.current = true;
    setSolvedState(true);
    setFailedOutcome(failed);

    if (reason === 'time') {
      sfx.play('wrong');
      setFeedback({ type: 'error', text: 'Time up · Step through the best moves below.' });
    } else if (reason === 'strikes') {
      setFeedback({ type: 'error', text: 'Out of tries · Step through the best moves below.' });
    }

    await db.moments.update(current.id, {
      solved: true,
      attempts: current.attempts + wrongAttempts + 1,
    });

    const dnaKey =
      current.lens === 'STEELMAN_DUEL'
        ? 'steelmanSurvival'
        : current.lens === 'INITIATIVE_DROP'
          ? 'quietAttack'
          : current.lens === 'QUIET_IMPROVEMENT'
            ? 'prophylaxis'
            : 'plyDepth';

    if (failed) {
      await updateSkillDna(dnaKey, -14, false);
      await queueMomentToFsrs(current, selectedFailureMode, { skipAnchor: false });
    } else {
      sfx.play('solve');
      const clean = wrongAttempts === 0 && hintsUsed === 0 && secondsLeft > 0;
      await updateSkillDna(dnaKey, clean ? 22 : 8, true);
      await queueMomentToFsrs(current, selectedFailureMode, { skipAnchor: clean });
    }
    await onRefreshData();
  };

  // Hard flag when clock hits 0 — no overtime guessing
  useEffect(() => {
    if (current && !solvedState && secondsLeft === 0 && !flaggedRef.current) {
      finalizeSolve(true, 'time');
    }
  }, [secondsLeft, solvedState, current?.id]);

  const handleNextMoment = () => {
    const nextPending = pending.find((m) => m.id !== current?.id) ?? pending[0];
    if (nextPending) {
      setActiveMomentId(nextPending.id);
    }
  };

  const resetCurrent = () => {
    if (!current || solvedState) return;
    setFen(current.fen);
    setActivePv(current.bestPvUci);
    setPvStep(0);
    setPliesProved(0);
    setSteelmanPliesDone(0);
    setLastMove(undefined);
    setReplayShapes([]);
    setFeedback(null);
  };

  const cardSwipe = useSwipe({
    onSwipeLeft: solvedState && pending.length > 0 ? handleNextMoment : undefined,
    disabled: !solvedState || pending.length === 0,
  });

  if (!current) {
    return (
      <div className="flex h-[65vh] flex-col items-center justify-center gap-4 text-center">
        <Crosshair className="h-8 w-8 text-[#756756]" />
        <div className="font-serif text-lg italic text-[#9e8f7b]">No moments to review</div>
        <button
          type="button"
          onClick={onGoToCommandDeck}
          className="rounded-sm bg-[#c8a15a] px-4 py-2 text-xs font-semibold text-[#140f0b] hover:bg-[#d9b672] cursor-pointer"
        >
          Sync games
        </button>
      </div>
    );
  }

  const lensPill = LENS_PILL[current.lens];
  const triesLeft = Math.max(0, MAX_STRIKES - wrongAttempts);
  const hideLensContext = blindLensMode && !solvedState;
  const effectiveDiagDone = diagnosticDone || blindLensMode;

  const toggleBlindLens = async () => {
    sfx.play('toggle');
    await updateCalibration({ blindLensMode: !blindLensMode });
    await onRefreshData();
  };

  const toggleThinkLock = async () => {
    sfx.play('toggle');
    const nextSec = thinkLockSetting > 0 ? 0 : 5;
    await updateCalibration({ thinkLockSeconds: nextSec });
    if (nextSec === 0) setThinkLockLeft(0);
    await onRefreshData();
  };

  const handleDiagnosticClick = (sq: string) => {
    if (effectiveDiagDone || solvedState || thinkLockLeft > 0) return;
    if (current.diagnosticTargetSquares.includes(sq)) {
      sfx.play('toggle');
      setDiagnosticSolvedByClick(true);
      setConfirmedDiagSquares(current.diagnosticTargetSquares);
      setDiagnosticDone(true);
      setDiagMessage(null);
    } else {
      sfx.play('wrong');
      setDiagMessage(`Not ${sq}`);
    }
  };

  const registerStrike = async (moveSan: string, detail?: string) => {
    sfx.play('wrong');
    const nextWrong = wrongAttempts + 1;
    setWrongAttempts(nextWrong);
    setHintsUsed((h) => Math.min(2, h + 1));

    if (nextWrong >= MAX_STRIKES) {
      await finalizeSolve(true, 'strikes');
      return;
    }

    const clue = detail ?? current.causalAnalysis?.hint1 ?? 'Check forcing moves first.';
    setFeedback({
      type: 'error',
      text: `${moveSan} is wrong (1 try left) · ${clue}`,
    });
  };

  const handleUserMove = async (from: string, to: string, promotion?: string) => {
    if (solvedState || checkingEngine || secondsLeft <= 0 || thinkLockLeft > 0) return;
    const chess = new Chess(fen);
    const mv = chess.move(promotion ? { from, to, promotion } : { from, to });
    if (!mv) return;

    const uci = moveToUci(mv);
    const fenAfterUser = chess.fen();

    if (current.lens === 'STEELMAN_DUEL') {
      setCheckingEngine(true);
      try {
        const beforeRes = await stockfish.analyze(fen, { depth: 9, multiPv: 1, movetime: 90 });
        const afterRes = await stockfish.analyze(fenAfterUser, { depth: 9, multiPv: 1, movetime: 90 });
        const winBefore = beforeRes.lines[0]
          ? winProbForColor(beforeRes.lines[0], current.sideToPlay, current.sideToPlay)
          : 50;
        const winAfter = afterRes.lines[0]
          ? winProbForColor(afterRes.lines[0], chess.turn() as 'w' | 'b', current.sideToPlay)
          : 50;

        if (winBefore - winAfter > 13 && uci !== current.bestPvUci[steelmanPliesDone]) {
          await registerStrike(mv.san, `Drops your chances by ${Math.round(winBefore - winAfter)}%.`);
          return;
        }

        playChessMoveSound(mv, chess.inCheck());
        setFen(fenAfterUser);
        setLastMove([from as Key, to as Key]);
        const nextPlies = steelmanPliesDone + 1;

        if (chess.isGameOver() || nextPlies >= 5) {
          setFeedback({ type: 'success', text: 'Survived!' });
          await finalizeSolve(false);
          return;
        }

        const replyUci = afterRes.bestMove;
        const replyMv = replyUci ? applyUciMove(chess, replyUci) : null;
        if (replyUci && replyMv) {
          window.setTimeout(() => playChessMoveSound(replyMv, chess.inCheck()), 110);
          setFen(chess.fen());
          setLastMove([replyUci.slice(0, 2) as Key, replyUci.slice(2, 4) as Key]);
          setSteelmanPliesDone(nextPlies + 1);
          setFeedback({
            type: 'info',
            text: `Good (${mv.san}) · Move ${Math.ceil((nextPlies + 1) / 2)} of 3`,
          });
        } else {
          await finalizeSolve(false);
        }
      } finally {
        setCheckingEngine(false);
      }
      return;
    }

    const expectedUci = activePv[pvStep];
    let accepted = uci === expectedUci;
    let deviatedBranch = false;

    if (!accepted && expectedUci) {
      setCheckingEngine(true);
      try {
        const bestEval = await stockfish.analyze(fen, { depth: 9, multiPv: 1, movetime: 90 });
        const playedEval = await stockfish.analyze(fenAfterUser, { depth: 9, multiPv: 1, movetime: 90 });
        if (bestEval.lines[0] && playedEval.lines[0]) {
          const wBest = winProbForColor(bestEval.lines[0], current.sideToPlay, current.sideToPlay);
          const wPlayed = winProbForColor(playedEval.lines[0], chess.turn() as 'w' | 'b', current.sideToPlay);
          if (wBest - wPlayed <= 4.5) {
            accepted = true;
            deviatedBranch = true;
          }
        }
      } finally {
        setCheckingEngine(false);
      }
    }

    if (!accepted) {
      await registerStrike(mv.san);
      return;
    }

    playChessMoveSound(mv, chess.inCheck());
    setFen(fenAfterUser);
    setLastMove([from as Key, to as Key]);
    const nextProved = pliesProved + 1;
    setPliesProved(nextProved);
    const targetUserPlies =
      current.lens === 'QUIET_IMPROVEMENT'
        ? 1
        : Math.max(1, Math.min(3, Math.ceil(current.bestPvUci.length / 2)));

    if (chess.isCheckmate() || nextProved >= targetUserPlies || (!deviatedBranch && pvStep + 1 >= activePv.length)) {
      setFeedback({
        type: 'success',
        text:
          current.lens === 'QUIET_IMPROVEMENT'
            ? `Solid improving move (${mv.san})`
            : `Nice (${mv.san})`,
      });
      await finalizeSolve(false);
      return;
    }

    let oppUci = !deviatedBranch ? activePv[pvStep + 1] : '';
    let nextBranchPv: string[] | null = null;
    if (!oppUci) {
      setCheckingEngine(true);
      try {
        const replyRes = await stockfish.analyze(fenAfterUser, { depth: 10, multiPv: 1, movetime: 110 });
        oppUci = replyRes.bestMove;
        nextBranchPv = (replyRes.lines[0]?.pv ?? []).slice(1);
      } finally {
        setCheckingEngine(false);
      }
    }

    const oppMv = oppUci ? applyUciMove(chess, oppUci) : null;
    if (oppUci && oppMv) {
      window.setTimeout(() => playChessMoveSound(oppMv, chess.inCheck()), 110);
      setFen(chess.fen());
      setLastMove([oppUci.slice(0, 2) as Key, oppUci.slice(2, 4) as Key]);
      if (chess.isGameOver() || (nextBranchPv !== null && nextBranchPv.length === 0)) {
        setFeedback({ type: 'success', text: 'Solved.' });
        await finalizeSolve(false);
      } else {
        if (nextBranchPv !== null) {
          setActivePv(nextBranchPv);
          setPvStep(0);
        } else {
          setPvStep(pvStep + 2);
        }
        setFeedback({ type: 'info', text: `${mv.san} · keep going` });
      }
    } else {
      await finalizeSolve(false);
    }
  };

  const handleTagFailureMode = async (mode: FailureMode) => {
    const prev = selectedFailureMode;
    setSelectedFailureMode(mode);
    await db.moments.update(current.id, { failureMode: mode });
    await recordFailureModeTag(prev, mode);
    await queueMomentToFsrs(current, mode);
    await onRefreshData();
  };

  const timerPct = Math.max(0, Math.min(100, (secondsLeft / timeLimit) * 100));

  return (
    <div className="space-y-4">
      {/* Salon Top Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {hideLensContext ? (
            <span className="rounded-sm border border-[#c8a15a]/25 bg-[#1b1511] px-2.5 py-0.5 text-xs font-medium tracking-wide text-[#b7a690]">
              Unlabeled
            </span>
          ) : (
            <span className={`rounded-sm border px-2.5 py-0.5 text-xs font-medium tracking-wide ${lensPill.tone}`}>
              {lensPill.label}
            </span>
          )}
          <span className="font-mono text-xs text-[#8a7a67]">
            Move {current.moveNumber}
          </span>
          {solvedState && current.timePressureTag === 'IMPULSE' && (
            <span className="rounded-sm border border-[#c8a15a]/40 bg-[#c8a15a]/12 px-2 py-0.5 font-mono text-[10px] font-medium text-[#dfbe7a]">
              Impulse · {current.thinkSeconds ?? 0}s
            </span>
          )}
          {solvedState && current.timePressureTag === 'TIME_TROUBLE' && (
            <span className="rounded-sm border border-[#a6342f]/40 bg-[#a6342f]/15 px-2 py-0.5 font-mono text-[10px] font-medium text-[#e58982]">
              Time trouble · {Math.round(current.clockRemainingSec ?? 0)}s left
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={toggleBlindLens}
            title={blindLensMode ? 'Blind mode: hides tactic labels until after you move' : 'Guided mode: shows tactic labels upfront'}
            className={`flex items-center gap-1 rounded-sm border px-2 py-0.5 text-[11px] font-medium transition cursor-pointer ${
              blindLensMode
                ? 'border-[#c8a15a]/40 bg-[#c8a15a]/15 text-[#dfbe7a]'
                : 'border-[#c8a15a]/18 bg-[#1b1511] text-[#8a7a67] hover:text-[#dfd2bc]'
            }`}
          >
            {blindLensMode ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
            {blindLensMode ? 'Blind' : 'Guided'}
          </button>
          <button
            type="button"
            onClick={toggleThinkLock}
            title="Pause board for 5s before moving to stop impulse blunders"
            className={`flex items-center gap-1 rounded-sm border px-2 py-0.5 text-[11px] font-medium transition cursor-pointer ${
              thinkLockSetting > 0
                ? 'border-[#c8a15a]/40 bg-[#c8a15a]/15 text-[#dfbe7a]'
                : 'border-[#c8a15a]/18 bg-[#1b1511] text-[#8a7a67] hover:text-[#dfd2bc]'
            }`}
          >
            {thinkLockSetting > 0 ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
            {thinkLockSetting > 0 ? `Lock ${thinkLockSetting}s` : 'No Lock'}
          </button>
          {/* 2-Strike Tries Indicator */}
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
          <span className="font-mono text-xs text-[#8a7a67]">{pending.length} left</span>
          <div
            onDoubleClick={resetCurrent}
            title="Double-tap to reset board"
            className={`select-none rounded-sm border px-3 py-0.5 font-mono text-xs font-semibold cursor-pointer ${
              secondsLeft <= 8
                ? 'border-[#a6342f]/60 bg-[#a6342f]/20 text-[#e58982]'
                : 'border-[#c8a15a]/25 bg-[#1b1511] text-[#dfbe7a]'
            }`}
          >
            {secondsLeft}s
          </div>
        </div>
      </div>

      {/* Hairline brass tension bar */}
      <div className="h-[2px] w-full overflow-hidden bg-[#261d16]">
        <div
          className={`h-full transition-all duration-1000 ${
            secondsLeft <= 8 ? 'bg-[#a6342f]' : 'bg-[#c8a15a]'
          }`}
          style={{ width: `${timerPct}%` }}
        />
      </div>

      {/* Board-First Arena */}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
        <div className="flex flex-col items-center">
          <ChessBoard
            fen={fen}
            orientation={current.sideToPlay}
            mode={
              solvedState || thinkLockLeft > 0
                ? 'viewOnly'
                : !effectiveDiagDone
                  ? 'selectSquare'
                  : 'play'
            }
            interactiveColor={current.sideToPlay}
            lastMove={lastMove}
            shapes={solvedState ? replayShapes : []}
            highlightedSquares={diagnosticSolvedByClick ? confirmedDiagSquares : []}
            onSquareClick={handleDiagnosticClick}
            onMove={handleUserMove}
            sizeClass="w-full max-w-[540px]"
          />
        </div>

        {/* Smoked Walnut Scorebook Card */}
        <div
          {...cardSwipe.bind}
          className="salon-card swipe-surface flex flex-col justify-between gap-5 rounded-sm p-5 transition-transform duration-75"
          style={{
            transform: cardSwipe.dragX < 0 ? `translateX(${cardSwipe.dragX * 0.25}px)` : undefined,
          }}
        >
          <div className="space-y-4">
            <div className="flex items-baseline justify-between gap-3 border-b border-[#c8a15a]/12 pb-3">
              <div>
                <div className="font-serif text-xl font-semibold text-[#f4ead8]">
                  {current.sideToPlay === 'w' ? 'White to move' : 'Black to move'}
                </div>
                <div className="mt-1 text-xs text-[#9e8f7b]">
                  {hideLensContext
                    ? 'Find the best move — strike, defend, or improve.'
                    : plainSummary(current)}
                </div>
              </div>
              {!hideLensContext && current.lens !== 'QUIET_IMPROVEMENT' && (
                <span
                  title="How much this mistake changed the chance to win"
                  className={`shrink-0 font-mono text-xs font-semibold ${
                    lensPill.isOppMistake ? 'text-[#dfbe7a]' : 'text-[#e58982]'
                  }`}
                >
                  {lensPill.isOppMistake
                    ? `+${current.winDropPct}% swing`
                    : `-${current.winDropPct}% win`}
                </span>
              )}
            </div>

            {!solvedState && thinkLockLeft > 0 && (
              <div className="flex items-center justify-between gap-2 rounded-sm border border-[#c8a15a]/35 bg-[#c8a15a]/12 px-3.5 py-2.5 text-xs text-[#ebd5a7]">
                <span>
                  Think Lock ({thinkLockLeft}s) · Scan checks, captures &amp; threats before moving
                </span>
                <span className="font-mono font-semibold text-[#dfbe7a]">{thinkLockLeft}s</span>
              </div>
            )}

            {!effectiveDiagDone && !solvedState && thinkLockLeft <= 0 && (
              <div className="flex items-center justify-between gap-3 rounded-sm border border-[#c8a15a]/30 bg-[#c8a15a]/10 px-3.5 py-2.5 text-xs text-[#ebd5a7]">
                <span>{diagMessage ?? current.diagnosticPrompt}</span>
                <button
                  type="button"
                  onClick={() => setDiagnosticDone(true)}
                  className="shrink-0 font-medium text-[#d4c4ac] hover:text-[#f4ead8] cursor-pointer"
                >
                  Skip
                </button>
              </div>
            )}

            {feedback && (
              <div
                className={`rounded-sm border px-3.5 py-2.5 text-xs ${
                  feedback.type === 'error'
                    ? 'border-[#a6342f]/40 bg-[#a6342f]/15 text-[#e58982]'
                    : feedback.type === 'success'
                      ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                      : 'border-[#c8a15a]/20 bg-[#140f0b]/60 text-[#d4c4ac]'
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

            {!solvedState && (
              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={() => {
                    const nextH = Math.min(2, hintsUsed + 1);
                    setHintsUsed(nextH);
                    const causal = current.causalAnalysis;
                    setFeedback({
                      type: 'info',
                      text: nextH === 1 ? (causal?.hint1 ?? '') : (causal?.hint2 ?? ''),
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
                    setWrongAttempts((w) => w + 1);
                    setHintsUsed(2);
                    setFeedback({
                      type: 'info',
                      text: 'Answer shown — step through the moves live on the board.',
                    });
                    await finalizeSolve(true, 'reveal');
                  }}
                />
              </div>
            )}

            {solvedState && (
              <div className="space-y-4">
                <InteractiveLinePlayer
                  baseFen={current.fen}
                  pvUci={current.bestPvUci}
                  initialStep={failedOutcome ? 1 : current.bestPvUci.length}
                  label={failedOutcome ? 'Best moves — tap or use arrows' : 'Winning line — replay live'}
                  tone={failedOutcome ? 'danger' : 'good'}
                  onStepChange={(step) => {
                    setFen(step.fen);
                    setLastMove(step.lastMove);
                    setReplayShapes(step.nextArrow ? [step.nextArrow] : []);
                  }}
                />

                {(current.causalAnalysis?.causalBreakdown ?? []).length > 0 && (
                  <ul className="salon-inset space-y-1 rounded-sm p-3 text-xs text-[#b7a690]">
                    {(current.causalAnalysis?.causalBreakdown ?? []).map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                )}

                <div>
                  <div className="mb-1.5 text-[11px] text-[#8a7a67]">Why did you miss it?</div>
                  <div className="flex flex-wrap gap-1.5">
                    {FAILURE_MODE_LABELS.map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => handleTagFailureMode(item.key)}
                        className={`rounded-sm border px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                          selectedFailureMode === item.key
                            ? 'border-[#a6342f]/60 bg-[#a6342f]/25 text-[#f0a59f]'
                            : 'border-[#c8a15a]/15 bg-[#140f0b]/60 text-[#9e8f7b] hover:text-[#f4ead8]'
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          {solvedState && pending.length > 0 && (
            <SwipeNextPill label="Swipe left for next" onNext={handleNextMoment} />
          )}
        </div>
      </div>
    </div>
  );
};
