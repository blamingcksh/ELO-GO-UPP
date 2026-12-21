import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  Eye,
  EyeOff,
  Lightbulb,
  Lock,
  RotateCcw,
  Unlock,
} from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../components/ChessBoard';
import { HoldButton, SwipeNextPill } from '../components/GestureControls';
import { InteractiveLinePlayer } from '../components/InteractiveLinePlayer';
import {
  db,
  incrementSessionsCompleted,
  recordFailureModeTag,
  updateCalibration,
  updateSkillDna,
} from '../db/database';
import { queueMomentToFsrs } from '../engine/fsrsManager';
import { normalizeEloForMaia } from '../engine/maiaAdapter';
import { maiaEngine } from '../engine/maiaEngine';
import {
  formatMove,
  formatPostMoveUci,
  formatUciMove,
  type NotationStyle,
  useNotationStyle,
} from '../engine/notation';
import { moveToUci } from '../engine/physics';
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
import type {
  AutopsyLens,
  FailureMode,
  GameRecord,
  MomentRecord,
  SkillProfileRecord,
} from '../types';

interface AutopsyArenaProps {
  moments: MomentRecord[];
  games: GameRecord[];
  profile: SkillProfileRecord;
  userElo?: number;
  eloSource?: GameRecord['source'] | null;
  gameFilterId?: string | null;
  onChangeGameFilter?: (gameId: string | null) => void;
  onRefreshData: () => Promise<void>;
  onGoToCommandDeck: () => void;
  onGoToRepeat: () => void;
}

const MAX_STRIKES = 2;
const EMPTY_SHAPES: DrawShape[] = [];
const EMPTY_SQUARES: string[] = [];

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
  TIME_BLEED: {
    label: 'Time Bleed',
    tone: 'border-[#c8a15a]/45 bg-[#c8a15a]/15 text-[#dfbe7a]',
    isOppMistake: false,
  },
};

function plainSummary(m: MomentRecord, style: NotationStyle): string {
  if (style === 'visual') {
    if (m.lens === 'QUIET_IMPROVEMENT') {
      return 'Quiet position — no tactic here. Find a solid improving move.';
    }
    if (m.lens === 'TIME_BLEED') {
      return m.causalSummary;
    }
    if (m.lens === 'ROLE_REVERSAL') {
      const played = formatPostMoveUci(m.fen, m.userPlayedUci, m.playedMoveSan, 'visual');
      return `You played ${played} (mistake). Play their side and punish it.`;
    }
    if (m.lens === 'INITIATIVE_DROP') {
      const played = m.userPlayedUci
        ? formatUciMove(m.fen, m.userPlayedUci, 'visual')
        : (m.playedMoveSan ?? 'Your move');
      if (m.causalSummary.toLowerCase().includes('allowed a draw')) {
        return `${played} allowed a draw from a won position. Find the winning move.`;
      }
      return `${played} was too slow. Find the sharper move to keep attacking.`;
    }
    if (m.lens === 'MISSED_PUNISHMENT') {
      const played = m.userPlayedUci
        ? formatUciMove(m.fen, m.userPlayedUci, 'visual')
        : (m.playedMoveSan ?? 'your move');
      if (m.opponentLastMoveUci) {
        const oppSan = m.causalSummary.match(/with ([^,.]+),/)?.[1];
        const opp = formatPostMoveUci(m.fen, m.opponentLastMoveUci, oppSan, 'visual');
        return `They slipped with ${opp}, and you played ${played}. Find the winning move.`;
      }
      return `They slipped up, and you played ${played}. Find the winning move.`;
    }
    if (m.lens === 'STEELMAN_DUEL') {
      const steelSan = m.causalSummary.match(/played ([^\s?]+) instead/)?.[1];
      const steel = m.steelmanReplyUci
        ? formatPostMoveUci(m.fen, m.steelmanReplyUci, steelSan, 'visual')
        : (steelSan ?? 'their sharpest move');
      return `What if they played ${steel} instead? Survive 3 moves.`;
    }
  }

  return m.causalSummary
    .replace(/Steelman mode replaced it with Stockfish's sharpest test/gi, 'What if they played')
    .replace(/Hold\/counterattack for 6 plies\.?/gi, 'Survive 3 moves.')
    .replace(/surrendered attacking momentum/gi, 'was too slow')
    .replace(/Execute the kill\.?/gi, 'Find the winning move.');
}

function getInitialLastMove(m: MomentRecord | null): [Key, Key] | undefined {
  if (!m) return undefined;
  const uci =
    m.lens === 'ROLE_REVERSAL'
      ? m.userPlayedUci
      : m.lens === 'STEELMAN_DUEL'
        ? m.steelmanReplyUci
        : m.opponentLastMoveUci;
  if (!uci || uci.length < 4) return undefined;
  return [uci.slice(0, 2) as Key, uci.slice(2, 4) as Key];
}

export const AutopsyArena: React.FC<AutopsyArenaProps> = ({
  moments,
  games,
  profile,
  userElo,
  eloSource,
  gameFilterId = null,
  onChangeGameFilter,
  onRefreshData,
  onGoToCommandDeck,
  onGoToRepeat,
}) => {
  const notationStyle = useNotationStyle();
  const [statusFilter, setStatusFilter] = useState<'pending' | 'all'>('pending');

  const gameScopedMoments = useMemo(
    () => (gameFilterId ? moments.filter((m) => m.gameId === gameFilterId) : moments),
    [moments, gameFilterId]
  );
  const pending = useMemo(() => gameScopedMoments.filter((m) => !m.solved), [gameScopedMoments]);
  const allPendingCount = useMemo(() => moments.filter((m) => !m.solved).length, [moments]);
  const [activeMomentId, setActiveMomentId] = useState<string | null>(
    () => pending[0]?.id ?? gameScopedMoments[0]?.id ?? null
  );

  // Only reassign activeMomentId when the pinned moment leaves gameScopedMoments (e.g. game deleted/filter changed),
  // NOT when it becomes solved — so the user can inspect the solution & replay before advancing.
  useEffect(() => {
    if (!activeMomentId || !gameScopedMoments.some((m) => m.id === activeMomentId)) {
      setActiveMomentId(pending[0]?.id ?? gameScopedMoments[0]?.id ?? null);
    }
  }, [activeMomentId, gameScopedMoments, pending]);

  const current = useMemo(
    () =>
      gameScopedMoments.find((m) => m.id === activeMomentId) ??
      pending[0] ??
      gameScopedMoments[0] ??
      null,
    [gameScopedMoments, activeMomentId, pending]
  );

  const visibleMoments = useMemo(() => {
    if (statusFilter === 'pending' && pending.length > 0) {
      if (current && current.solved && !pending.some((m) => m.id === current.id)) {
        return [current, ...pending];
      }
      return pending;
    }
    return gameScopedMoments;
  }, [statusFilter, pending, gameScopedMoments, current]);

  const gamesById = useMemo(() => {
    const map = new Map<string, GameRecord>();
    for (const g of games) map.set(g.id, g);
    return map;
  }, [games]);

  const currentGame = current ? gamesById.get(current.gameId) : undefined;
  const currentIdx = current ? visibleMoments.findIndex((m) => m.id === current.id) : -1;

  const [fen, setFen] = useState<string>(current?.fen ?? new Chess().fen());
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(() => getInitialLastMove(current));
  const [replayShapes, setReplayShapes] = useState<DrawShape[]>(EMPTY_SHAPES);
  const [activePv, setActivePv] = useState<string[]>(current?.bestPvUci ?? []);
  const [pvStep, setPvStep] = useState(0);
  const [pliesProved, setPliesProved] = useState(0);
  const [steelmanPliesDone, setSteelmanPliesDone] = useState(0);
  const [steelmanOnPv, setSteelmanOnPv] = useState(true);
  const [playedLineUci, setPlayedLineUci] = useState<string[]>([]);
  const [branchContinuationPv, setBranchContinuationPv] = useState<string[]>([]);
  const [replayBranch, setReplayBranch] = useState<'yours' | 'best'>('best');
  const [snapVersion, setSnapVersion] = useState(0);
  const [isLocalRetry, setIsLocalRetry] = useState(false);
  const [diagnosticDone, setDiagnosticDone] = useState(false);
  const [diagnosticSolvedByClick, setDiagnosticSolvedByClick] = useState(false);
  const [confirmedDiagSquares, setConfirmedDiagSquares] = useState<string[]>(EMPTY_SQUARES);
  const [diagMessage, setDiagMessage] = useState<string | null>(null);
  const [maiaRead, setMaiaRead] = useState<{ label: string; pct: number; elo: number } | null>(null);

  const [hintsUsed, setHintsUsed] = useState(0);
  const [wrongAttempts, setWrongAttempts] = useState(0);
  const [nudgeUsed, setNudgeUsed] = useState(false);
  const [evalBaseline, setEvalBaseline] = useState<PuzzleEvalBaseline | undefined>(undefined);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'info' | 'success'; text: string } | null>(null);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const [solvedState, setSolvedState] = useState(false);
  const [failedOutcome, setFailedOutcome] = useState(false);
  const [selectedFailureMode, setSelectedFailureMode] = useState<FailureMode | undefined>(undefined);
  const [justFinishedQueue, setJustFinishedQueue] = useState(false);

  const blindLensMode = profile.calibration.blindLensMode ?? true;
  const thinkLockSetting = profile.calibration.thinkLockSeconds ?? 0;
  const commitMode = profile.calibration.commitMode ?? false;
  const [candidateSquares, setCandidateSquares] = useState<string[]>(EMPTY_SQUARES);
  const [candidatesCommitted, setCandidatesCommitted] = useState(false);

  const timeLimit = profile.calibration.autopsySeconds;
  const timeLimitRef = useRef(timeLimit);
  timeLimitRef.current = timeLimit;
  const thinkLockRef = useRef(thinkLockSetting);
  thinkLockRef.current = thinkLockSetting;

  const [secondsLeft, setSecondsLeft] = useState(timeLimit);
  const [thinkLockLeft, setThinkLockLeft] = useState(() =>
    current?.solved ? 0 : thinkLockSetting
  );
  const flaggedRef = useRef(false);
  const replySoundTimerRef = useRef<number | null>(null);
  const playedLineRef = useRef<string[]>([]);
  const branchContinuationRef = useRef<string[]>([]);

  useEffect(() => {
    return () => {
      if (replySoundTimerRef.current !== null) {
        window.clearTimeout(replySoundTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!current) return;
    setFen(current.fen);
    setLastMove(getInitialLastMove(current));
    setReplayShapes(EMPTY_SHAPES);
    setActivePv(current.bestPvUci);
    setPvStep(0);
    setPliesProved(0);
    setSteelmanPliesDone(0);
    setSteelmanOnPv(true);
    setPlayedLineUci([]);
    setBranchContinuationPv([]);
    playedLineRef.current = [];
    branchContinuationRef.current = [];
    setReplayBranch('best');
    setIsLocalRetry(false);
    setDiagnosticDone(current.diagnosticTargetSquares.length === 0);
    setDiagnosticSolvedByClick(false);
    setConfirmedDiagSquares(EMPTY_SQUARES);
    setDiagMessage(null);
    setMaiaRead(null);
    setHintsUsed(0);
    setWrongAttempts(0);
    setNudgeUsed(false);
    setEvalBaseline(undefined);
    setFeedback(null);
    setSolvedState(current.solved);
    setFailedOutcome(false);
    setSelectedFailureMode(current.failureMode);
    setCandidateSquares(EMPTY_SQUARES);
    setCandidatesCommitted(false);
    setSecondsLeft(timeLimitRef.current);
    setThinkLockLeft(current.solved ? 0 : thinkLockRef.current);
    flaggedRef.current = current.solved;
    setJustFinishedQueue(false);
  }, [current?.id]);

  // Strictly post-solve Maia-2 human move likelihood (never runs or displays pre-solve)
  useEffect(() => {
    if (!current || !solvedState || !maiaEngine.isReady()) {
      setMaiaRead(null);
      return;
    }
    let cancelled = false;
    const normElo = normalizeEloForMaia(userElo, eloSource);
    const targetUci = current.bestPvUci[0] ?? '';
    const playedUci = current.userPlayedUci ?? '';
    void maiaEngine.predict(current.fen, normElo, normElo).then((pred) => {
      if (cancelled || !pred) return;
      const playedHit = playedUci ? pred.moves.find((m) => m.uci === playedUci) : undefined;
      const bestHit = targetUci ? pred.moves.find((m) => m.uci === targetUci) : undefined;
      const pick = playedHit && playedHit.prob >= 0.05 ? { label: 'your move', pct: Math.round(playedHit.prob * 100) }
        : bestHit ? { label: 'best move', pct: Math.round(bestHit.prob * 100) }
        : null;
      if (pick) {
        setMaiaRead({ label: pick.label, pct: pick.pct, elo: normElo });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [current?.id, solvedState, userElo, eloSource]);

  useEffect(() => {
    if (!current || solvedState || thinkLockLeft <= 0) return;
    const id = window.setInterval(() => {
      setThinkLockLeft((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [current?.id, solvedState, thinkLockLeft > 0]);

  useEffect(() => {
    if (!current || solvedState || thinkLockLeft > 0 || checkingEngine) return;
    const id = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) return 0;
        const next = prev - 1;
        if (next <= 5) sfx.play('tick');
        return next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [current?.id, solvedState, thinkLockLeft > 0, checkingEngine]);

  const finalizeSolve = async (failed = false, reason?: 'time' | 'strikes' | 'reveal') => {
    if (!current || flaggedRef.current) return;
    flaggedRef.current = true;

    const currentPlayed = playedLineRef.current;
    const hasBranchDeviation =
      currentPlayed.length > 0 &&
      currentPlayed.some((uci, idx) => uci !== current.bestPvUci[idx]);

    if (
      failed &&
      hasBranchDeviation &&
      branchContinuationRef.current.length === 0
    ) {
      try {
        const c = new Chess(fen);
        if (!c.isGameOver()) {
          const contRes = await stockfish.analyze(fen, { depth: 10, multiPv: 1, movetime: 120 });
          const contPv = contRes.lines[0]?.pv.slice(0, 4) ?? [];
          branchContinuationRef.current = contPv;
          setBranchContinuationPv(contPv);
        }
      } catch {
        // fallback cleanly to played prefix without extra continuation
      }
    }

    const plan = buildReplayBranches({
      bestPvUci: current.bestPvUci,
      playedLineUci: currentPlayed,
      continuationPvUci: branchContinuationRef.current,
      failed,
    });
    setReplayBranch(plan.hasDeviation ? 'yours' : 'best');

    setSolvedState(true);
    setFailedOutcome(failed);

    if (reason === 'time') {
      sfx.play('wrong');
      setFeedback({ type: 'error', text: 'Time up · Step through the best moves below.' });
    } else if (reason === 'strikes') {
      setFeedback({ type: 'error', text: 'Out of tries · Step through the best moves below.' });
    }

    if (isLocalRetry) {
      if (!failed) sfx.play('solve');
      return;
    }

    const wasLastPending = !current.solved && allPendingCount <= 1;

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

    const isNonFsrsLens =
      current.lens === 'QUIET_IMPROVEMENT' || current.lens === 'TIME_BLEED';

    if (failed) {
      await updateSkillDna(dnaKey, -14, false);
      if (!isNonFsrsLens) {
        await queueMomentToFsrs(current, selectedFailureMode, { skipAnchor: false, userElo });
      }
    } else {
      sfx.play('solve');
      const clean = wrongAttempts === 0 && hintsUsed === 0 && secondsLeft > 0;
      await updateSkillDna(dnaKey, clean ? 22 : 8, true);
      if (!isNonFsrsLens) {
        await queueMomentToFsrs(current, selectedFailureMode, { skipAnchor: clean, userElo });
      }
    }

    if (wasLastPending) {
      await incrementSessionsCompleted();
      setJustFinishedQueue(true);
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
    } else if (visibleMoments.length > 1 && currentIdx >= 0) {
      setActiveMomentId(visibleMoments[(currentIdx + 1) % visibleMoments.length].id);
    }
  };

  const resetCurrent = () => {
    if (!current || solvedState || checkingEngine) return;
    sfx.play('toggle');
    setFen(current.fen);
    setActivePv(current.bestPvUci);
    setPvStep(0);
    setPliesProved(0);
    setSteelmanPliesDone(0);
    setSteelmanOnPv(true);
    setPlayedLineUci([]);
    setBranchContinuationPv([]);
    playedLineRef.current = [];
    branchContinuationRef.current = [];
    setReplayBranch('best');
    setLastMove(getInitialLastMove(current));
    setReplayShapes(EMPTY_SHAPES);
    setEvalBaseline(undefined);
    setFeedback(null);
    setSnapVersion((v) => v + 1);
  };

  const handleRetryMoment = () => {
    if (!current) return;
    sfx.play('toggle');
    flaggedRef.current = false;
    setIsLocalRetry(true);
    setSolvedState(false);
    setFailedOutcome(false);
    setFen(current.fen);
    setActivePv(current.bestPvUci);
    setPvStep(0);
    setPliesProved(0);
    setSteelmanPliesDone(0);
    setSteelmanOnPv(true);
    setPlayedLineUci([]);
    setBranchContinuationPv([]);
    playedLineRef.current = [];
    branchContinuationRef.current = [];
    setReplayBranch('best');
    setLastMove(getInitialLastMove(current));
    setReplayShapes(EMPTY_SHAPES);
    setDiagnosticDone(current.diagnosticTargetSquares.length === 0);
    setDiagnosticSolvedByClick(false);
    setConfirmedDiagSquares(EMPTY_SQUARES);
    setDiagMessage(null);
    setMaiaRead(null);
    setHintsUsed(0);
    setWrongAttempts(0);
    setNudgeUsed(false);
    setEvalBaseline(undefined);
    setFeedback(null);
    setCandidateSquares(EMPTY_SQUARES);
    setCandidatesCommitted(false);
    setSecondsLeft(timeLimitRef.current);
    setThinkLockLeft(thinkLockRef.current);
    setSnapVersion((v) => v + 1);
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

  const toggleCommitMode = async () => {
    sfx.play('toggle');
    const next = !commitMode;
    await updateCalibration({ commitMode: next });
    if (!next) {
      setCandidateSquares(EMPTY_SQUARES);
      setCandidatesCommitted(false);
    }
    await onRefreshData();
  };

  const needsCandidateCommit =
    commitMode &&
    !solvedState &&
    thinkLockLeft <= 0 &&
    effectiveDiagDone &&
    !candidatesCommitted;

  const handleBoardSquareClick = (sq: string) => {
    if (needsCandidateCommit) {
      sfx.play('toggle');
      setCandidateSquares((prev) => {
        if (prev.includes(sq)) return prev.filter((s) => s !== sq);
        const next = [...prev, sq];
        if (next.length >= 2) {
          setCandidatesCommitted(true);
        }
        return next;
      });
      return;
    }
    handleDiagnosticClick(sq);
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

  const registerStrike = async (moveLabel: string, detail?: string) => {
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
      text: `${moveLabel} is wrong (1 try left) · ${clue}`,
    });
  };

  const handleUserMove = async (from: string, to: string, promotion?: string) => {
    if (solvedState || checkingEngine || secondsLeft <= 0 || thinkLockLeft > 0) return;

    if (current.lens === 'STEELMAN_DUEL') {
      setCheckingEngine(true);
      try {
        const res = await judgeSteelmanMove({
          fen,
          from,
          to,
          promotion,
          sideToPlay: current.sideToPlay,
          bestPvUci: current.bestPvUci,
          steelmanPliesDone,
          onOriginalPv: steelmanOnPv,
        });
        if (res.outcome === 'illegal') {
          setSnapVersion((v) => v + 1);
          return;
        }
        if (res.outcome === 'wrong') {
          setSnapVersion((v) => v + 1);
          await registerStrike(
            formatMove(res.move, { style: notationStyle }),
            `Drops your chances by ${res.dropPct}%.`
          );
          return;
        }
        playChessMoveSound(res.move, res.inCheck);
        setFen(res.nextFen);
        setLastMove(res.oppLastMove ?? res.lastMove);
        const stepMoves = [moveToUci(res.move)];
        if (res.oppMove) stepMoves.push(moveToUci(res.oppMove));
        const nextPlayed = [...playedLineRef.current, ...stepMoves];
        playedLineRef.current = nextPlayed;
        setPlayedLineUci(nextPlayed);

        if (res.outcome === 'solved') {
          branchContinuationRef.current = [];
          setBranchContinuationPv([]);
          setFeedback({ type: 'success', text: 'Survived!' });
          await finalizeSolve(false);
          return;
        }
        if (replySoundTimerRef.current !== null) window.clearTimeout(replySoundTimerRef.current);
        replySoundTimerRef.current = window.setTimeout(
          () => playChessMoveSound(res.oppMove, res.oppInCheck),
          110
        );
        const steelCont = res.nextContinuationPv.slice(0, 4);
        branchContinuationRef.current = steelCont;
        setBranchContinuationPv(steelCont);
        setSteelmanPliesDone(res.nextSteelmanPlies);
        setSteelmanOnPv(res.nextOnOriginalPv);
        setFeedback({
          type: 'info',
          text: `Good (${formatMove(res.move, { style: notationStyle, inCheck: res.inCheck })}) · Survived ${res.userMovesSurvived} of 3`,
        });
      } finally {
        setCheckingEngine(false);
      }
      return;
    }

    const isQuietLike =
      current.lens === 'QUIET_IMPROVEMENT' || current.lens === 'TIME_BLEED';
    const targetUserPlies = isQuietLike
      ? 1
      : Math.max(1, Math.min(3, Math.ceil(current.bestPvUci.length / 2)));

    setCheckingEngine(true);
    try {
      const res = await judgeStandardPuzzleMove({
        fen,
        from,
        to,
        promotion,
        sideToPlay: current.sideToPlay,
        activePv,
        pvStep,
        pliesProved,
        targetUserPlies,
        toleranceWinPct: isQuietLike ? 5.5 : 2.5,
        startFen: current.fen,
        baseline: evalBaseline,
        isQuiet: isQuietLike,
        canNudge: !nudgeUsed && !isQuietLike,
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
        setSnapVersion((v) => v + 1);
        await registerStrike(
          formatMove(res.move, { style: notationStyle }),
          formatRejectReasonDetail(res.reason)
        );
        return;
      }

      playChessMoveSound(res.move, res.inCheck);
      setFen(res.nextFen);
      setLastMove(res.oppLastMove ?? res.lastMove);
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
        const solvedMoveLabel = formatMove(res.move, {
          style: notationStyle,
          inCheck: res.inCheck,
        });
        setFeedback({
          type: 'success',
          text:
            current.lens === 'QUIET_IMPROVEMENT'
              ? `Solid improving move (${solvedMoveLabel})`
              : current.lens === 'TIME_BLEED'
                ? `Clean rapid choice (${solvedMoveLabel})`
                : `Nice (${solvedMoveLabel})`,
        });
        await finalizeSolve(false);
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

  const handleTagFailureMode = async (mode: FailureMode) => {
    const prev = selectedFailureMode;
    setSelectedFailureMode(mode);
    await db.moments.update(current.id, { failureMode: mode });
    await recordFailureModeTag(prev, mode);
    if (current.lens !== 'QUIET_IMPROVEMENT' && current.lens !== 'TIME_BLEED') {
      await queueMomentToFsrs(current, mode, { userElo });
    }
    await onRefreshData();
  };

  const timerPct = Math.max(0, Math.min(100, (secondsLeft / timeLimit) * 100));
  const bestFirstLabel = current.bestPvUci[0]
    ? formatUciMove(current.fen, current.bestPvUci[0], notationStyle)
    : '';
  const playedMoveLabel =
    current.userPlayedUci &&
    current.lens !== 'ROLE_REVERSAL' &&
    current.lens !== 'STEELMAN_DUEL'
      ? formatUciMove(current.fen, current.userPlayedUci, notationStyle)
      : (current.playedMoveSan ?? '');
  const showPlayedVsBest =
    solvedState &&
    Boolean(playedMoveLabel) &&
    current.lens !== 'ROLE_REVERSAL' &&
    current.lens !== 'STEELMAN_DUEL' &&
    Boolean(bestFirstLabel) &&
    playedMoveLabel !== bestFirstLabel;

  const branchPlan = buildReplayBranches({
    bestPvUci: current.bestPvUci,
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
      ? 'Your line — continuation from where you paused'
      : 'Your winning line — replay live'
    : failedOutcome
      ? 'Engine best — tap or use arrows'
      : 'Engine best — replay live';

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
          <span className="font-mono text-xs text-[#8a7a67]">Move {current.moveNumber}</span>
          {currentGame && (
            <span className="hidden sm:inline truncate max-w-[230px] text-xs text-[#756756]">
              · {currentGame.white} vs {currentGame.black}
              {currentGame.timeControl && currentGame.timeControl !== 'unknown'
                ? ` (${currentGame.timeControl})`
                : ''}
            </span>
          )}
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
          {solvedState && current.timePressureTag === 'OVERTHINK' && (
            <span className="rounded-sm border border-[#c8a15a]/40 bg-[#c8a15a]/15 px-2 py-0.5 font-mono text-[10px] font-medium text-[#dfbe7a]">
              Overthink · {Math.round(current.thinkSeconds ?? 0)}s
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Status & Game Filters */}
          <div className="inline-flex rounded-sm border border-[#c8a15a]/18 bg-[#120e0b] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => {
                sfx.play('toggle');
                setStatusFilter('pending');
                if (current.solved && pending.length > 0) {
                  setActiveMomentId(pending[0].id);
                }
              }}
              className={`rounded-xs px-2 py-0.5 transition cursor-pointer ${
                statusFilter === 'pending' && pending.length > 0
                  ? 'bg-[#2a2018] text-[#dfbe7a]'
                  : 'text-[#8a7a67] hover:text-[#dfd2bc]'
              }`}
            >
              Pending ({pending.length})
            </button>
            <button
              type="button"
              onClick={() => {
                sfx.play('toggle');
                setStatusFilter('all');
              }}
              className={`rounded-xs px-2 py-0.5 transition cursor-pointer ${
                statusFilter === 'all' || pending.length === 0
                  ? 'bg-[#2a2018] text-[#dfbe7a]'
                  : 'text-[#8a7a67] hover:text-[#dfd2bc]'
              }`}
            >
              All ({gameScopedMoments.length})
            </button>
          </div>

          {games.length > 1 && onChangeGameFilter && (
            <select
              aria-label="Filter by game"
              value={gameFilterId ?? ''}
              onChange={(e) => {
                sfx.play('toggle');
                onChangeGameFilter(e.target.value || null);
              }}
              className="max-w-[160px] rounded-sm border border-[#c8a15a]/18 bg-[#16110d] px-2 py-0.5 text-[11px] text-[#d4c4ac] focus:border-[#c8a15a] focus:outline-none cursor-pointer"
            >
              <option value="">All games ({moments.length})</option>
              {games.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.white} vs {g.black}
                </option>
              ))}
            </select>
          )}

          {/* Queue Navigator */}
          {visibleMoments.length > 1 && (
            <div className="inline-flex items-center gap-1 rounded-sm border border-[#c8a15a]/18 bg-[#16110d] px-1 py-0.5">
              <button
                type="button"
                aria-label="Previous moment"
                onClick={() => {
                  sfx.play('toggle');
                  const prevIdx = (currentIdx - 1 + visibleMoments.length) % visibleMoments.length;
                  setActiveMomentId(visibleMoments[prevIdx].id);
                }}
                className="rounded-xs p-0.5 text-[#8a7a67] hover:text-[#f4ead8] cursor-pointer"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <select
                aria-label="Select moment"
                value={current.id}
                onChange={(e) => {
                  sfx.play('toggle');
                  setActiveMomentId(e.target.value);
                }}
                className="bg-transparent font-mono text-[11px] text-[#d4c4ac] focus:outline-none cursor-pointer"
              >
                {visibleMoments.map((m, idx) => (
                  <option key={m.id} value={m.id} className="bg-[#16110d] text-[#eae0ce]">
                    {m.solved ? '✓' : '•'} #{idx + 1} · M{m.moveNumber}
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-label="Next moment"
                onClick={() => {
                  sfx.play('toggle');
                  const nextIdx = (currentIdx + 1) % visibleMoments.length;
                  setActiveMomentId(visibleMoments[nextIdx].id);
                }}
                className="rounded-xs p-0.5 text-[#8a7a67] hover:text-[#f4ead8] cursor-pointer"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={toggleBlindLens}
            title={
              blindLensMode
                ? 'Blind mode: hides tactic labels until after you move'
                : 'Guided mode: shows tactic labels upfront'
            }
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

          <button
            type="button"
            onClick={toggleCommitMode}
            title="Mark 2 candidate squares (or Forced) before moving"
            className={`flex items-center gap-1 rounded-sm border px-2 py-0.5 text-[11px] font-medium transition cursor-pointer ${
              commitMode
                ? 'border-[#c8a15a]/40 bg-[#c8a15a]/15 text-[#dfbe7a]'
                : 'border-[#c8a15a]/18 bg-[#1b1511] text-[#8a7a67] hover:text-[#dfd2bc]'
            }`}
          >
            Commit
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

          {!solvedState && (
            <button
              type="button"
              onClick={resetCurrent}
              title="Reset position"
              aria-label="Reset position"
              className="flex h-6 w-6 items-center justify-center rounded-sm border border-[#c8a15a]/20 bg-[#1b1511] text-[#9e8f7b] hover:border-[#c8a15a]/50 hover:text-[#f4ead8] cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
            </button>
          )}

          <div
            className={`select-none rounded-sm border px-3 py-0.5 font-mono text-xs font-semibold ${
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
              solvedState || thinkLockLeft > 0 || checkingEngine
                ? 'viewOnly'
                : !effectiveDiagDone || needsCandidateCommit
                  ? 'selectSquare'
                  : 'play'
            }
            interactiveColor={current.sideToPlay}
            lastMove={lastMove}
            shapes={
              solvedState
                ? replayShapes
                : candidateSquares.length > 0
                  ? candidateSquares.map((sq) => ({ orig: sq as Key, brush: 'yellow' as const }))
                  : EMPTY_SHAPES
            }
            highlightedSquares={diagnosticSolvedByClick ? confirmedDiagSquares : EMPTY_SQUARES}
            onSquareClick={handleBoardSquareClick}
            onMove={handleUserMove}
            boardSyncKey={snapVersion}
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
                    : plainSummary(current, notationStyle)}
                </div>
              </div>
              {!hideLensContext &&
                current.lens !== 'QUIET_IMPROVEMENT' &&
                current.lens !== 'TIME_BLEED' && (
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

            {needsCandidateCommit && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-[#c8a15a]/35 bg-[#c8a15a]/10 px-3.5 py-2.5 text-xs text-[#ebd5a7]">
                <span>
                  Commit candidates ({candidateSquares.length}/2) — tap 2 target squares first
                </span>
                <button
                  type="button"
                  onClick={() => {
                    sfx.play('toggle');
                    setCandidatesCommitted(true);
                  }}
                  className="shrink-0 rounded-xs border border-[#c8a15a]/40 bg-[#1b1511] px-2.5 py-1 text-[11px] font-medium text-[#dfbe7a] hover:border-[#c8a15a] cursor-pointer"
                >
                  Only 1 forced move
                </button>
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
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {showPlayedVsBest ? (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="whitespace-nowrap rounded-xs border border-[#a6342f]/40 bg-[#a6342f]/15 px-2 py-0.5 font-mono text-[#e58982]">
                        Played: {playedMoveLabel}
                      </span>
                      <span className="whitespace-nowrap rounded-xs border border-[#4c8662]/40 bg-[#4c8662]/15 px-2 py-0.5 font-mono text-[#88c29d]">
                        Best: {bestFirstLabel}
                      </span>
                    </div>
                  ) : (
                    <span className="text-[11px] text-[#8a7a67]">Replay or drill again</span>
                  )}
                  <button
                    type="button"
                    onClick={handleRetryMoment}
                    className="flex items-center gap-1 rounded-sm border border-[#c8a15a]/25 bg-[#140f0b] px-2.5 py-1 text-[11px] font-medium text-[#dfbe7a] transition hover:border-[#c8a15a] cursor-pointer"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Retry
                  </button>
                </div>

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
                  key={`${current.id}-${showingYourBranch ? 'yours' : 'best'}-${activeReplayPv.join(',')}`}
                  baseFen={current.fen}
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

                {(current.causalAnalysis?.causalBreakdown ?? []).length > 0 && (
                  <ul className="salon-inset space-y-1 rounded-sm p-3 text-xs text-[#b7a690]">
                    {(current.causalAnalysis?.causalBreakdown ?? []).map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                )}

                {maiaRead && (
                  <div className="rounded-sm border border-[#4c8662]/30 bg-[#140f0b]/60 px-3 py-1.5 text-[11px] text-[#b7a690]">
                    Human read:{' '}
                    <span className="font-mono font-semibold text-[#88c29d]">
                      {maiaRead.pct}%
                    </span>{' '}
                    of ~{maiaRead.elo}s play {maiaRead.label} here
                  </div>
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

                {(pending.length === 0 || justFinishedQueue) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-[#4c8662]/40 bg-[#4c8662]/12 px-3.5 py-2.5 text-xs">
                    <span className="flex items-center gap-1.5 font-medium text-[#88c29d]">
                      <CheckCircle2 className="h-4 w-4" />
                      Review queue cleared!
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={onGoToRepeat}
                        className="rounded-xs bg-[#c8a15a] px-2.5 py-1 text-[11px] font-semibold text-[#140f0b] hover:bg-[#d9b672] cursor-pointer"
                      >
                        Open Repeat
                      </button>
                      <button
                        type="button"
                        onClick={onGoToCommandDeck}
                        className="rounded-xs border border-[#c8a15a]/25 bg-[#140f0b] px-2.5 py-1 text-[11px] text-[#d4c4ac] hover:text-[#f4ead8] cursor-pointer"
                      >
                        Home
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {solvedState && pending.length > 0 && <SwipeNextPill onNext={handleNextMoment} />}
        </div>
      </div>
    </div>
  );
};
