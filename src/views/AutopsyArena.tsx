import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Check, Crosshair, Lightbulb } from 'lucide-react';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../components/ChessBoard';
import { HoldButton, SwipeNextPill } from '../components/GestureControls';
import { db, recordFailureModeTag, updateSkillDna } from '../db/database';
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

const FAILURE_MODES: FailureMode[] = [
  'Tunnel Vision',
  'Horizon Cut-off',
  'Hope Chess',
  'Missed Gift',
  'Initiative Drop',
  'Phantom Fear',
];

const LENS_PILL: Record<AutopsyLens, { label: string; tone: string }> = {
  ROLE_REVERSAL: { label: 'Role Reversal', tone: 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]' },
  MISSED_PUNISHMENT: { label: 'Missed Gift', tone: 'border-[#c8a15a]/45 bg-[#c8a15a]/15 text-[#dfbe7a]' },
  STEELMAN_DUEL: { label: 'Steelman', tone: 'border-[#9a7861]/45 bg-[#9a7861]/15 text-[#e0c8b4]' },
  INITIATIVE_DROP: { label: 'Initiative', tone: 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]' },
};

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
  const [selectedFailureMode, setSelectedFailureMode] = useState<FailureMode | undefined>(undefined);

  const timeLimit = profile.calibration.autopsySeconds;
  const [secondsLeft, setSecondsLeft] = useState(timeLimit);
  const timerActiveRef = useRef(true);

  useEffect(() => {
    if (!current) return;
    setFen(current.fen);
    setLastMove(undefined);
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
    setSelectedFailureMode(current.failureMode);
    setSecondsLeft(timeLimit);
    timerActiveRef.current = !current.solved;
  }, [current?.id, timeLimit]);

  useEffect(() => {
    if (!current || solvedState) return;
    const id = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          timerActiveRef.current = false;
          sfx.play('wrong');
          return 0;
        }
        const next = prev - 1;
        if (next <= 5) sfx.play('tick');
        return next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [current?.id, solvedState]);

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
        <div className="font-serif text-lg italic text-[#9e8f7b]">No moments queued</div>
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

  const handleDiagnosticClick = (sq: string) => {
    if (diagnosticDone || solvedState) return;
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

  const finalizeSolve = async (surrendered = false) => {
    setSolvedState(true);
    timerActiveRef.current = false;
    await db.moments.update(current.id, {
      solved: true,
      attempts: current.attempts + wrongAttempts + 1,
    });
    const dnaKey =
      current.lens === 'STEELMAN_DUEL'
        ? 'steelmanSurvival'
        : current.lens === 'INITIATIVE_DROP'
          ? 'quietAttack'
          : 'plyDepth';

    if (surrendered) {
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

  const handleUserMove = async (from: string, to: string, promotion?: string) => {
    if (solvedState || checkingEngine) return;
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
          sfx.play('wrong');
          setWrongAttempts((w) => w + 1);
          setHintsUsed((h) => Math.min(2, h + 1));
          setFeedback({
            type: 'error',
            text: `${mv.san} drops -${Math.round(winBefore - winAfter)}%`,
          });
          return;
        }

        playChessMoveSound(mv, chess.inCheck());
        setFen(fenAfterUser);
        setLastMove([from as Key, to as Key]);
        const nextPlies = steelmanPliesDone + 1;

        if (chess.isGameOver() || nextPlies >= 5) {
          setFeedback({ type: 'success', text: 'Held.' });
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
          setFeedback({ type: 'info', text: `${nextPlies + 1}/6` });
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
      sfx.play('wrong');
      const nextWrong = wrongAttempts + 1;
      setWrongAttempts(nextWrong);
      setHintsUsed((h) => Math.min(2, h + 1));
      const causal = current.causalAnalysis;
      setFeedback({
        type: 'error',
        text:
          nextWrong === 1
            ? `${mv.san} fails · ${causal?.hint1 ?? 'Recalculate forcing lines.'}`
            : `${mv.san} fails · ${causal?.hint2 ?? 'Focus on the critical target.'}`,
      });
      return;
    }

    playChessMoveSound(mv, chess.inCheck());
    setFen(fenAfterUser);
    setLastMove([from as Key, to as Key]);
    const nextProved = pliesProved + 1;
    setPliesProved(nextProved);
    const targetUserPlies = Math.max(1, Math.min(3, Math.ceil(current.bestPvUci.length / 2)));

    if (chess.isCheckmate() || nextProved >= targetUserPlies || (!deviatedBranch && pvStep + 1 >= activePv.length)) {
      setFeedback({ type: 'success', text: `Proved (${mv.san})` });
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
        setFeedback({ type: 'success', text: 'Proved.' });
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
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className={`rounded-sm border px-2.5 py-0.5 text-xs font-medium tracking-wide ${lensPill.tone}`}>
            {lensPill.label}
          </span>
          <span className="font-mono text-xs text-[#8a7a67]">
            M{current.moveNumber} · L{current.depthLayer}
          </span>
        </div>

        <div className="flex items-center gap-3">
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
            mode={!diagnosticDone && !solvedState ? 'selectSquare' : solvedState ? 'viewOnly' : 'play'}
            interactiveColor={current.sideToPlay}
            lastMove={lastMove}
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
                  {current.sideToPlay === 'w' ? 'White to play' : 'Black to play'}
                </div>
                <div className="mt-1 text-xs text-[#9e8f7b]">{current.causalSummary}</div>
              </div>
              <span className="shrink-0 font-mono text-xs font-semibold text-[#e58982]">
                -{current.winDropPct}%
              </span>
            </div>

            {!diagnosticDone && !solvedState && (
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
                Checking line...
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
                  title="Causal hint"
                  className="flex h-9 w-9 items-center justify-center rounded-sm border border-[#c8a15a]/25 bg-[#140f0b]/70 text-[#dfbe7a] transition hover:border-[#c8a15a]/60 cursor-pointer"
                >
                  <Lightbulb className="h-4 w-4" />
                </button>

                <HoldButton
                  label="Hold to reveal"
                  onConfirm={async () => {
                    setWrongAttempts((w) => w + 1);
                    setHintsUsed(2);
                    setFeedback({
                      type: 'info',
                      text: `PV: ${current.bestPvUci.join(' ')}`,
                    });
                    await finalizeSolve(true);
                  }}
                />
              </div>
            )}

            {solvedState && (
              <div className="space-y-4">
                <div className="salon-inset rounded-sm p-3.5">
                  <div className="flex items-center gap-1.5 font-mono text-xs font-semibold text-[#88c29d]">
                    <Check className="h-3.5 w-3.5" />
                    {current.bestPvUci.join(' ')}
                  </div>
                  <ul className="mt-2 space-y-1 text-xs text-[#b7a690]">
                    {(current.causalAnalysis?.causalBreakdown ?? []).map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {FAILURE_MODES.map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => handleTagFailureMode(mode)}
                      className={`rounded-sm border px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                        selectedFailureMode === mode
                          ? 'border-[#a6342f]/60 bg-[#a6342f]/25 text-[#f0a59f]'
                          : 'border-[#c8a15a]/15 bg-[#140f0b]/60 text-[#9e8f7b] hover:text-[#f4ead8]'
                      }`}
                    >
                      {mode}
                    </button>
                  ))}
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
