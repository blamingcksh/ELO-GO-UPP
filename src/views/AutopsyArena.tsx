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
    tone: 'bg-[#d96b52]/20 text-[#f08c75]',
    isOppMistake: false,
  },
  MISSED_PUNISHMENT: {
    label: 'Missed Win',
    tone: 'bg-[#d4b483]/20 text-[#d4b483]',
    isOppMistake: true,
  },
  STEELMAN_DUEL: {
    label: 'Tough Reply',
    tone: 'bg-[#d4b483]/18 text-[#e0c8a0]',
    isOppMistake: true,
  },
  INITIATIVE_DROP: {
    label: 'Keep Attacking',
    tone: 'bg-[#7fb069]/20 text-[#9ad082]',
    isOppMistake: false,
  },
  QUIET_IMPROVEMENT: {
    label: 'Quiet Position',
    tone: 'bg-[#7fb069]/18 text-[#9ad082]',
    isOppMistake: false,
  },
  TIME_BLEED: {
    label: 'Time Bleed',
    tone: 'bg-[#d4b483]/18 text-[#d4b483]',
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
        <Crosshair className="h-8 w-8 text-[#85948b]" />
        <div className="text-base font-medium text-[#a8b5ac]">No moments to review</div>
        <button
          type="button"
          onClick={onGoToCommandDeck}
          className="rounded-full bg-[#7fb069] px-5 py-2 text-xs font-semibold text-[#111614] hover:brightness-105 cursor-pointer"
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

  const ringRadius = 24;
  const ringCirc = 2 * Math.PI * ringRadius;
  const ringOffset = ringCirc * (1 - timerPct / 100);
  const ringColor = secondsLeft <= 8 ? '#d96b52' : '#7fb069';

  return (
    <div className="space-y-4">
      {/* Compact Queue & Filter Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {hideLensContext ? (
            <span className="rounded-full bg-[#212c26] px-3 py-1 text-xs font-medium text-[#c5d1c9]">
              Unlabeled
            </span>
          ) : (
            <span className={`rounded-full px-3 py-1 text-xs font-semibold ${lensPill.tone}`}>
              {lensPill.label}
            </span>
          )}
          <span className="font-mono text-xs text-[#85948b]">M{current.moveNumber}</span>
          {currentGame && (
            <span className="hidden max-w-[230px] truncate text-xs text-[#85948b] sm:inline">
              {currentGame.white && currentGame.white !== '?' ? currentGame.white : 'White'} vs{' '}
              {currentGame.black && currentGame.black !== '?' ? currentGame.black : 'Black'}
            </span>
          )}
          {solvedState && current.timePressureTag === 'IMPULSE' && (
            <span className="rounded-full bg-[#d4b483]/18 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#d4b483]">
              Impulse {current.thinkSeconds ?? 0}s
            </span>
          )}
          {solvedState && current.timePressureTag === 'TIME_TROUBLE' && (
            <span className="rounded-full bg-[#d96b52]/20 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#f08c75]">
              Low clock {Math.round(current.clockRemainingSec ?? 0)}s
            </span>
          )}
          {solvedState && current.timePressureTag === 'OVERTHINK' && (
            <span className="rounded-full bg-[#d4b483]/18 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#d4b483]">
              Overthink {Math.round(current.thinkSeconds ?? 0)}s
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex rounded-full bg-[#18201c] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => {
                sfx.play('toggle');
                setStatusFilter('pending');
                if (current.solved && pending.length > 0) {
                  setActiveMomentId(pending[0].id);
                }
              }}
              className={`rounded-full px-2.5 py-1 font-medium transition cursor-pointer ${
                statusFilter === 'pending' && pending.length > 0
                  ? 'bg-[#2a3730] text-[#e8ece6]'
                  : 'text-[#85948b] hover:text-[#e8ece6]'
              }`}
            >
              Pending {pending.length}
            </button>
            <button
              type="button"
              onClick={() => {
                sfx.play('toggle');
                setStatusFilter('all');
              }}
              className={`rounded-full px-2.5 py-1 font-medium transition cursor-pointer ${
                statusFilter === 'all' || pending.length === 0
                  ? 'bg-[#2a3730] text-[#e8ece6]'
                  : 'text-[#85948b] hover:text-[#e8ece6]'
              }`}
            >
              All {gameScopedMoments.length}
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
              className="h-7 max-w-[155px] rounded-full bg-[#18201c] px-2.5 text-[11px] text-[#c5d1c9] focus:outline-none cursor-pointer"
            >
              <option value="" className="bg-[#18201c]">All games</option>
              {games.map((g) => (
                <option key={g.id} value={g.id} className="bg-[#18201c]">
                  {g.white} vs {g.black}
                </option>
              ))}
            </select>
          )}

          {visibleMoments.length > 1 && (
            <div className="inline-flex h-7 items-center gap-0.5 rounded-full bg-[#18201c] px-1">
              <button
                type="button"
                aria-label="Previous moment"
                onClick={() => {
                  sfx.play('toggle');
                  const prevIdx = (currentIdx - 1 + visibleMoments.length) % visibleMoments.length;
                  setActiveMomentId(visibleMoments[prevIdx].id);
                }}
                className="flex h-6 w-6 items-center justify-center rounded-full text-[#a8b5ac] hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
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
                className="bg-transparent font-mono text-[11px] text-[#e8ece6] focus:outline-none cursor-pointer"
              >
                {visibleMoments.map((m, idx) => (
                  <option key={m.id} value={m.id} className="bg-[#18201c] text-[#e8ece6]">
                    {m.solved ? '✓' : '•'} #{idx + 1} M{m.moveNumber}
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
                className="flex h-6 w-6 items-center justify-center rounded-full text-[#a8b5ac] hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Board-First Arena */}
      <div className="grid grid-cols-1 items-center gap-7 lg:grid-cols-[minmax(320px,540px)_1fr]">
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

        {/* Calm Kyoto Review Card */}
        <div
          {...cardSwipe.bind}
          className="kyoto-surface swipe-surface flex flex-col justify-between gap-5 p-5 transition-transform duration-75 sm:p-6"
          style={{
            transform: cardSwipe.dragX < 0 ? `translateX(${cardSwipe.dragX * 0.25}px)` : undefined,
          }}
        >
          <div className="space-y-4">
            {/* Turn + Arc Timer */}
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2.5">
                  <span
                    className={`h-3 w-3 rounded-full ring-1 ring-white/25 ${
                      current.sideToPlay === 'w' ? 'bg-[#e8ece6]' : 'bg-[#111614]'
                    }`}
                  />
                  <span className="text-[22px] font-semibold tracking-tight text-[#e8ece6]">
                    {current.sideToPlay === 'w' ? 'White' : 'Black'}
                  </span>
                  {!hideLensContext &&
                    current.lens !== 'QUIET_IMPROVEMENT' &&
                    current.lens !== 'TIME_BLEED' && (
                      <span
                        title="Win-chance swing"
                        className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold ${
                          lensPill.isOppMistake
                            ? 'bg-[#d4b483]/18 text-[#d4b483]'
                            : 'bg-[#d96b52]/20 text-[#f08c75]'
                        }`}
                      >
                        {lensPill.isOppMistake
                          ? `+${current.winDropPct}%`
                          : `-${current.winDropPct}%`}
                      </span>
                    )}
                </div>
                {!hideLensContext && (
                  <div className="mt-1 text-xs text-[#a8b5ac]">
                    {plainSummary(current, notationStyle)}
                  </div>
                )}
              </div>

              {/* Circular SVG Countdown Ring */}
              <div className="relative flex h-14 w-14 shrink-0 items-center justify-center">
                <svg width="56" height="56" style={{ transform: 'rotate(-90deg)' }}>
                  <circle
                    cx="28"
                    cy="28"
                    r={ringRadius}
                    fill="none"
                    stroke="rgba(232,236,230,0.1)"
                    strokeWidth="4"
                  />
                  <circle
                    cx="28"
                    cy="28"
                    r={ringRadius}
                    fill="none"
                    stroke={ringColor}
                    strokeWidth="4"
                    strokeLinecap="round"
                    strokeDasharray={ringCirc}
                    strokeDashoffset={ringOffset}
                    style={{ transition: 'stroke-dashoffset 0.9s linear' }}
                  />
                </svg>
                <span className="absolute font-mono text-[13px] font-semibold text-[#e8ece6]">
                  {secondsLeft}
                </span>
              </div>
            </div>

            {/* Compact Mode Toggle Pills */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={toggleBlindLens}
                title={blindLensMode ? 'Blind: hides tactic labels' : 'Guided: shows tactic labels'}
                className={`flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition cursor-pointer ${
                  blindLensMode
                    ? 'bg-[#7fb069] font-semibold text-[#111614]'
                    : 'bg-[#212c26] text-[#c5d1c9] hover:bg-[#2a3730]'
                }`}
              >
                {blindLensMode ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                {blindLensMode ? 'Blind' : 'Guided'}
              </button>

              <button
                type="button"
                onClick={toggleThinkLock}
                title="Pause board for 5s before moving"
                className={`flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition cursor-pointer ${
                  thinkLockSetting > 0
                    ? 'bg-[#7fb069] font-semibold text-[#111614]'
                    : 'bg-[#212c26] text-[#c5d1c9] hover:bg-[#2a3730]'
                }`}
              >
                {thinkLockSetting > 0 ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
                {thinkLockSetting > 0 ? `${thinkLockSetting}s` : 'Off'}
              </button>

              <button
                type="button"
                onClick={toggleCommitMode}
                title="Mark 2 candidate squares before moving"
                className={`flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition cursor-pointer ${
                  commitMode
                    ? 'bg-[#7fb069] font-semibold text-[#111614]'
                    : 'bg-[#212c26] text-[#c5d1c9] hover:bg-[#2a3730]'
                }`}
              >
                Commit
              </button>

              {!solvedState && (
                <button
                  type="button"
                  onClick={resetCurrent}
                  title="Reset position"
                  aria-label="Reset position"
                  className="ml-auto flex h-8 w-8 items-center justify-center rounded-full bg-[#212c26] text-[#c5d1c9] transition hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* Tries Row */}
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
                <span className="ml-1 font-mono">{triesLeft} tries</span>
              </div>
              {thinkLockLeft > 0 && !solvedState && (
                <span className="flex items-center gap-1 rounded-full bg-[#d4b483]/18 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-[#d4b483]">
                  <Lock className="h-3 w-3" />
                  {thinkLockLeft}s
                </span>
              )}
            </div>

            {needsCandidateCommit && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#d4b483]/15 px-3.5 py-2 text-xs text-[#d4b483]">
                <span className="font-mono font-semibold">
                  Candidates {candidateSquares.length}/2
                </span>
                <button
                  type="button"
                  onClick={() => {
                    sfx.play('toggle');
                    setCandidatesCommitted(true);
                  }}
                  className="rounded-full bg-[#212c26] px-3 py-1 text-[11px] font-medium text-[#e8ece6] hover:bg-[#2a3730] cursor-pointer"
                >
                  Forced
                </button>
              </div>
            )}

            {!effectiveDiagDone && !solvedState && thinkLockLeft <= 0 && (
              <div className="flex items-center justify-between gap-3 rounded-xl bg-[#d4b483]/15 px-3.5 py-2 text-xs text-[#d4b483]">
                <span>{diagMessage ?? current.diagnosticPrompt}</span>
                <button
                  type="button"
                  onClick={() => setDiagnosticDone(true)}
                  className="shrink-0 font-semibold text-[#e8ece6] hover:text-[#7fb069] cursor-pointer"
                >
                  Skip
                </button>
              </div>
            )}

            {feedback && (
              <div
                className={`rounded-xl px-3.5 py-2.5 text-xs font-medium ${
                  feedback.type === 'error'
                    ? 'bg-[#d96b52]/18 text-[#f08c75]'
                    : feedback.type === 'success'
                      ? 'bg-[#7fb069]/18 text-[#9ad082]'
                      : 'bg-[#111614] text-[#c5d1c9]'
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

            {!solvedState && (
              <div className="flex items-center justify-between gap-2 pt-1">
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
                  className="flex h-10 items-center gap-1.5 rounded-full bg-[#212c26] px-4 text-xs font-medium text-[#e8ece6] transition hover:bg-[#2a3730] cursor-pointer"
                >
                  <Lightbulb className="h-3.5 w-3.5 text-[#d4b483]" />
                  Hint
                </button>

                <HoldButton
                  label="Hold to reveal"
                  onConfirm={async () => {
                    setWrongAttempts((w) => w + 1);
                    setHintsUsed(2);
                    setFeedback({
                      type: 'info',
                      text: 'Answer shown',
                    });
                    await finalizeSolve(true, 'reveal');
                  }}
                />
              </div>
            )}

            {solvedState && (
              <div className="space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {showPlayedVsBest ? (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="whitespace-nowrap rounded-full bg-[#d96b52]/20 px-2.5 py-0.5 font-mono font-semibold text-[#f08c75]">
                        {playedMoveLabel}
                      </span>
                      <span className="whitespace-nowrap rounded-full bg-[#7fb069]/20 px-2.5 py-0.5 font-mono font-semibold text-[#9ad082]">
                        {bestFirstLabel}
                      </span>
                    </div>
                  ) : (
                    <span className="text-[11px] text-[#85948b]">Replay</span>
                  )}
                  <button
                    type="button"
                    onClick={handleRetryMoment}
                    className="flex items-center gap-1 rounded-full bg-[#212c26] px-3 py-1 text-[11px] font-medium text-[#e8ece6] transition hover:bg-[#2a3730] cursor-pointer"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Retry
                  </button>
                </div>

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
                  <ul className="kyoto-inset space-y-1 p-3 text-xs text-[#c5d1c9]">
                    {(current.causalAnalysis?.causalBreakdown ?? []).map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                )}

                {maiaRead && (
                  <div className="kyoto-inset px-3 py-2 text-[11px] text-[#c5d1c9]">
                    <span className="font-mono font-semibold text-[#7fb069]">{maiaRead.pct}%</span>{' '}
                    of ~{maiaRead.elo}s play {maiaRead.label}
                  </div>
                )}

                <div>
                  <div className="mb-1.5 text-[11px] font-medium text-[#85948b]">Why?</div>
                  <div className="flex flex-wrap gap-1.5">
                    {FAILURE_MODE_LABELS.map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => handleTagFailureMode(item.key)}
                        className={`rounded-full px-3 py-1 text-[11px] font-medium transition cursor-pointer ${
                          selectedFailureMode === item.key
                            ? 'bg-[#d96b52] font-semibold text-[#111614]'
                            : 'bg-[#212c26] text-[#c5d1c9] hover:bg-[#2a3730] hover:text-[#e8ece6]'
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                {(pending.length === 0 || justFinishedQueue) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[#7fb069]/18 px-3.5 py-2.5 text-xs">
                    <span className="flex items-center gap-1.5 font-semibold text-[#9ad082]">
                      <CheckCircle2 className="h-4 w-4" />
                      Queue cleared
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={onGoToRepeat}
                        className="rounded-full bg-[#7fb069] px-3 py-1 text-[11px] font-semibold text-[#111614] hover:brightness-105 cursor-pointer"
                      >
                        Repeat
                      </button>
                      <button
                        type="button"
                        onClick={onGoToCommandDeck}
                        className="rounded-full bg-[#212c26] px-3 py-1 text-[11px] font-medium text-[#e8ece6] hover:bg-[#2a3730] cursor-pointer"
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
