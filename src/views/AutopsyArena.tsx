import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  Eye,
  EyeOff,
  Info,
  Lightbulb,
  Lock,
  RotateCcw,
  Tag,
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
} from '../db/database';
import { recordPillarEvidence } from '../engine/learnerModel';
import { queueMomentToFsrs } from '../engine/fsrsManager';
import { classifyMaiaMomentInsight, normalizeEloForMaia } from '../engine/maiaAdapter';
import { maiaEngine } from '../engine/maiaEngine';
import {
  formatMove,
  formatUciMove,
  useNotationStyle,
} from '../engine/notation';
import { moveToUci } from '../engine/physics';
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
  const [maiaRead, setMaiaRead] = useState<{
    label: string;
    pct: number;
    elo: number;
    tag?: string;
    detail?: string;
  } | null>(null);
  const [selectedVarIdx, setSelectedVarIdx] = useState(0);
  const [showNotes, setShowNotes] = useState(false);
  const [showWhyTags, setShowWhyTags] = useState(false);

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
  const activeRunIdRef = useRef(0);
  const judgeAbortRef = useRef<AbortController | null>(null);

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
    if (!current) return;
    activeRunIdRef.current++;
    judgeAbortRef.current?.abort();
    judgeAbortRef.current = null;
    setCheckingEngine(false);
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
    setSelectedVarIdx(0);
    setIsLocalRetry(false);
    setDiagnosticDone(current.diagnosticTargetSquares.length === 0);
    setDiagnosticSolvedByClick(false);
    setConfirmedDiagSquares(EMPTY_SQUARES);
    setDiagMessage(null);
    setMaiaRead(null);
    setShowNotes(false);
    setShowWhyTags(false);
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

  // Seed cache immediately from precomputed lines/branches & warm current/next legacy positions in background
  useEffect(() => {
    if (!current) return;
    seedCacheFromPrecomputed(current.fen, current.precomputedLines, current.precomputedBranches);

    const controller = new AbortController();
    if (!current.solved && (!current.precomputedLines?.length || (current.analysisDepth ?? 0) < 15)) {
      void stockfish.warmPosition(current.fen, {
        depth: 16,
        multiPv: 5,
        movetime: 2000,
        signal: controller.signal,
      });
    }

    const nextPending = pending.find((m) => m.id !== current.id);
    if (nextPending) {
      seedCacheFromPrecomputed(
        nextPending.fen,
        nextPending.precomputedLines,
        nextPending.precomputedBranches
      );
      if (!nextPending.precomputedLines?.length || (nextPending.analysisDepth ?? 0) < 15) {
        void stockfish.warmPosition(nextPending.fen, {
          depth: 15,
          multiPv: 4,
          movetime: 1600,
          signal: controller.signal,
        });
      }
    }

    return () => {
      controller.abort();
    };
  }, [current?.id, current?.solved, current?.analysisDepth]);

  // Strictly post-solve Maia-2 human move likelihood (never runs or displays pre-solve)
  useEffect(() => {
    if (!current || !solvedState) {
      setMaiaRead(null);
      return;
    }

    const formatTag = (tag?: string) => {
      if (tag === 'COMMON_TRAP') return 'Common Trap';
      if (tag === 'FINDABLE_TACTIC') return 'Findable';
      if (tag === 'ENGINE_ONLY') return 'Engine-Only';
      if (tag === 'BLINDSPOT') return 'Blindspot';
      return undefined;
    };

    const applyInsight = (insight: NonNullable<MomentRecord['maiaInsight']>) => {
      const playedPct =
        insight.playedMoveProb !== undefined ? Math.round(insight.playedMoveProb * 100) : undefined;
      const bestPct = Math.round(insight.bestMoveProb * 100);
      const topSummary = insight.topHumanMoves
        .slice(0, 3)
        .map((m) => `${formatUciMove(current.fen, m.uci, notationStyle)} ${Math.round(m.prob * 100)}%`)
        .join(' · ');
      const showPlayed = playedPct !== undefined && playedPct >= 5;
      const detailParts: string[] = [];
      if (playedPct !== undefined) detailParts.push(`Played: ${playedPct}%`);
      detailParts.push(`Best: ${bestPct}%`);
      if (topSummary) detailParts.push(`Top: ${topSummary}`);

      setMaiaRead({
        label: showPlayed ? 'your move' : 'best move',
        pct: showPlayed ? playedPct! : bestPct,
        elo: insight.elo,
        tag: formatTag(insight.tag),
        detail: detailParts.join(' · '),
      });
    };

    if (current.maiaInsight) {
      applyInsight(current.maiaInsight);
      return;
    }

    if (!maiaEngine.isReady()) {
      setMaiaRead(null);
      return;
    }

    let cancelled = false;
    const normElo = normalizeEloForMaia(userElo, eloSource);
    const targetUci = current.bestPvUci[0] ?? '';
    const playedUci =
      current.lens === 'STEELMAN_DUEL' || !current.userPlayedUci ? undefined : current.userPlayedUci;

    (async () => {
      const activePred = await maiaEngine.predict(current.fen, normElo, normElo);
      const playedPred =
        current.lens === 'ROLE_REVERSAL' && current.fenBefore
          ? await maiaEngine.predict(current.fenBefore, normElo, normElo)
          : null;
      if (cancelled || !activePred) return;
      const insight = classifyMaiaMomentInsight({
        elo: normElo,
        bestUci: targetUci,
        playedUci,
        activeMoves: activePred.moves,
        playedContextMoves: playedPred?.moves,
        topEngineLines: current.precomputedLines,
      });
      applyInsight(insight);
    })();

    return () => {
      cancelled = true;
    };
  }, [current?.id, solvedState, userElo, eloSource, notationStyle]);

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
          const contRes = await stockfish.analyze(fen, { depth: 14, multiPv: 1, movetime: 1000 });
          const contPv = contRes.lines[0]?.pv.slice(0, 6) ?? [];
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

    const pillar =
      current.lens === 'STEELMAN_DUEL'
        ? 'conversionClock'
        : current.lens === 'INITIATIVE_DROP'
          ? 'tacticalSpeed'
          : current.lens === 'QUIET_IMPROVEMENT'
            ? 'boardVision'
            : 'calculation';

    const isNonFsrsLens =
      current.lens === 'QUIET_IMPROVEMENT' || current.lens === 'TIME_BLEED';

    if (failed) {
      await recordPillarEvidence(pillar, {
        solved: false,
        quality: 'fail',
        source: 'srs',
        legacyDnaKey: dnaKey,
        legacyDelta: -14,
      });
      if (!isNonFsrsLens) {
        await queueMomentToFsrs(current, selectedFailureMode, {
          skipAnchor: false,
          failed: true,
          clean: false,
          userElo,
        });
      }
    } else {
      sfx.play('solve');
      const clean = wrongAttempts === 0 && hintsUsed === 0 && secondsLeft > 0;
      await recordPillarEvidence(pillar, {
        solved: true,
        quality: clean ? 'perfect' : 'hard',
        source: 'srs',
        legacyDnaKey: dnaKey,
        legacyDelta: clean ? 22 : 8,
      });
      if (!isNonFsrsLens) {
        await queueMomentToFsrs(current, selectedFailureMode, {
          skipAnchor: clean,
          failed: false,
          clean,
          userElo,
        });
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
    if (!current || solvedState) return;
    activeRunIdRef.current++;
    judgeAbortRef.current?.abort();
    judgeAbortRef.current = null;
    setCheckingEngine(false);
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
    setSelectedVarIdx(0);
    setLastMove(getInitialLastMove(current));
    setReplayShapes(EMPTY_SHAPES);
    setEvalBaseline(undefined);
    setFeedback(null);
    setSnapVersion((v) => v + 1);
  };

  const handleRetryMoment = () => {
    if (!current) return;
    activeRunIdRef.current++;
    judgeAbortRef.current?.abort();
    judgeAbortRef.current = null;
    setCheckingEngine(false);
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
    setSelectedVarIdx(0);
    setLastMove(getInitialLastMove(current));
    setReplayShapes(EMPTY_SHAPES);
    setDiagnosticDone(current.diagnosticTargetSquares.length === 0);
    setDiagnosticSolvedByClick(false);
    setConfirmedDiagSquares(EMPTY_SQUARES);
    setDiagMessage(null);
    setMaiaRead(null);
    setShowNotes(false);
    setShowWhyTags(false);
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

    const runId = ++activeRunIdRef.current;
    judgeAbortRef.current?.abort();
    const controller = new AbortController();
    judgeAbortRef.current = controller;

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
          startFen: current.fen,
          precomputedLines: current.precomputedLines,
          precomputedBranches: current.precomputedBranches,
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
        const steelCont = res.nextContinuationPv.slice(0, 6);
        branchContinuationRef.current = steelCont;
        setBranchContinuationPv(steelCont);
        setSteelmanPliesDone(res.nextSteelmanPlies);
        setSteelmanOnPv(res.nextOnOriginalPv);
        setFeedback({
          type: 'info',
          text: `Good (${formatMove(res.move, { style: notationStyle, inCheck: res.inCheck })}) · Survived ${res.userMovesSurvived} of 3`,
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
        precomputedLines: current.precomputedLines,
        precomputedBranches: current.precomputedBranches,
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
        setFeedback({
          type: 'success',
          text:
            current.lens === 'QUIET_IMPROVEMENT'
              ? 'Solid'
              : current.lens === 'TIME_BLEED'
                ? 'Clean'
                : 'Nice',
        });
        await finalizeSolve(false);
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
  const variationLines = current.precomputedLines ?? [];
  const selectedVar = !showingYourBranch && variationLines[selectedVarIdx] ? variationLines[selectedVarIdx] : null;
  const activeReplayPv = showingYourBranch
    ? branchPlan.yourPvUci
    : selectedVar
      ? selectedVar.pv
      : branchPlan.bestPvUci;
  const activeReplayInitStep = showingYourBranch
    ? branchPlan.yourInitialStep
    : selectedVar && selectedVarIdx > 0
      ? Math.min(1, selectedVar.pv.length)
      : branchPlan.bestInitialStep;
  const activeReplayLabel = showingYourBranch
    ? 'Your line'
    : selectedVar && selectedVarIdx > 0
      ? `Line #${selectedVarIdx + 1}`
      : 'Best';
  const formatVarEval = (v: NonNullable<MomentRecord['precomputedLines']>[number]) => {
    if (v.mate !== null) return v.mate > 0 ? `#${v.mate}` : `#-${Math.abs(v.mate)}`;
    const val = (v.scoreCp / 100).toFixed(1);
    return v.scoreCp >= 0 ? `+${val}` : val;
  };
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
            <span
              title={`${currentGame.white} vs ${currentGame.black}`}
              className="hidden max-w-[140px] truncate text-xs text-[#85948b] sm:inline"
            >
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
      <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
        <div className="flex w-full flex-col items-center">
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
          className="kyoto-surface swipe-surface flex min-w-0 flex-col justify-between gap-5 p-5 transition-transform duration-75 sm:p-6"
          style={{
            transform: cardSwipe.dragX < 0 ? `translateX(${cardSwipe.dragX * 0.25}px)` : undefined,
          }}
        >
          <div className="space-y-4">
            {/* Header: Turn + Timer (unsolved) OR Compact Solved Summary */}
            <div className="flex items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`h-3 w-3 rounded-full ring-1 ring-white/25 ${
                    current.sideToPlay === 'w' ? 'bg-[#e8ece6]' : 'bg-[#111614]'
                  }`}
                />
                <span className="text-[20px] font-semibold tracking-tight text-[#e8ece6]">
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
                {solvedState && (
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                      failedOutcome
                        ? 'bg-[#d96b52]/20 text-[#f08c75]'
                        : 'bg-[#7fb069]/20 text-[#9ad082]'
                    }`}
                  >
                    {failedOutcome ? 'Missed' : feedback?.text ?? 'Solved'}
                  </span>
                )}
              </div>

              {!solvedState ? (
                <div className="relative flex h-12 w-12 shrink-0 items-center justify-center">
                  <svg width="48" height="48" style={{ transform: 'rotate(-90deg)' }}>
                    <circle
                      cx="24"
                      cy="24"
                      r={20}
                      fill="none"
                      stroke="rgba(232,236,230,0.1)"
                      strokeWidth="3.5"
                    />
                    <circle
                      cx="24"
                      cy="24"
                      r={20}
                      fill="none"
                      stroke={ringColor}
                      strokeWidth="3.5"
                      strokeLinecap="round"
                      strokeDasharray={2 * Math.PI * 20}
                      strokeDashoffset={2 * Math.PI * 20 * (1 - timerPct / 100)}
                      style={{ transition: 'stroke-dashoffset 0.9s linear' }}
                    />
                  </svg>
                  <span className="absolute font-mono text-xs font-semibold text-[#e8ece6]">
                    {secondsLeft}
                  </span>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={handleRetryMoment}
                  title="Retry"
                  className="flex h-8 items-center gap-1 rounded-full bg-[#212c26] px-3 text-[11px] font-medium text-[#e8ece6] transition hover:bg-[#2a3730] cursor-pointer"
                >
                  <RotateCcw className="h-3 w-3" />
                  Retry
                </button>
              )}
            </div>

            {!solvedState && (
              <>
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

                  <button
                    type="button"
                    onClick={resetCurrent}
                    title="Reset position"
                    aria-label="Reset position"
                    className="ml-auto flex h-8 w-8 items-center justify-center rounded-full bg-[#212c26] text-[#c5d1c9] transition hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </button>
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
                    <span className="ml-1 font-mono">{triesLeft}</span>
                  </div>
                  {thinkLockLeft > 0 && (
                    <span className="flex items-center gap-1 rounded-full bg-[#d4b483]/18 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-[#d4b483]">
                      <Lock className="h-3 w-3" />
                      {thinkLockLeft}s
                    </span>
                  )}
                </div>
              </>
            )}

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

            {!solvedState && feedback && (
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
                    setFeedback(null);
                    await finalizeSolve(true, 'reveal');
                  }}
                />
              </div>
            )}

            {solvedState && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {showPlayedVsBest && (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="whitespace-nowrap rounded-full bg-[#d96b52]/20 px-2.5 py-0.5 font-mono font-semibold text-[#f08c75]">
                        {playedMoveLabel}
                      </span>
                      <span className="whitespace-nowrap rounded-full bg-[#7fb069]/20 px-2.5 py-0.5 font-mono font-semibold text-[#9ad082]">
                        {bestFirstLabel}
                      </span>
                    </div>
                  )}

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
                </div>

                <InteractiveLinePlayer
                  key={`${current.id}-${showingYourBranch ? 'yours' : `var${selectedVarIdx}`}-${activeReplayPv.join(',')}`}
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

                {variationLines.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {variationLines.slice(0, 3).map((v, idx) => {
                      const active = !showingYourBranch && selectedVarIdx === idx;
                      return (
                        <button
                          key={`${v.uci}-${idx}`}
                          type="button"
                          onClick={() => {
                            sfx.play('toggle');
                            setReplayBranch('best');
                            setSelectedVarIdx(idx);
                          }}
                          className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 font-mono text-[11px] transition cursor-pointer ${
                            active
                              ? 'bg-[#7fb069]/25 font-semibold text-[#9ad082]'
                              : 'bg-[#18201c] text-[#a8b5ac] hover:bg-[#2a3730] hover:text-[#e8ece6]'
                          }`}
                        >
                          <span className="text-[10px] opacity-70">#{idx + 1}</span>
                          <span>{formatUciMove(current.fen, v.uci, notationStyle)}</span>
                          <span className="text-[#d4b483]">{formatVarEval(v)}</span>
                        </button>
                      );
                    })}
                    {current.analysisDepth && (
                      <span className="ml-auto font-mono text-[10px] text-[#85948b]">
                        d{current.analysisDepth}
                      </span>
                    )}
                  </div>
                )}

                {/* Compact Post-Solve Chips Row */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {maiaRead && (
                    <span
                      title={maiaRead.detail ?? `${maiaRead.pct}% of ~${maiaRead.elo}s play ${maiaRead.label}`}
                      className="rounded-full bg-[#212c26] px-2.5 py-1 font-mono text-[11px] font-semibold text-[#9ad082]"
                    >
                      {maiaRead.tag ? `${maiaRead.tag} · ` : ''}
                      {maiaRead.pct}% @{maiaRead.elo}
                    </span>
                  )}

                  {(current.causalAnalysis?.causalBreakdown ?? []).length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        sfx.play('toggle');
                        setShowNotes((v) => !v);
                      }}
                      className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                        showNotes
                          ? 'bg-[#7fb069] font-semibold text-[#111614]'
                          : 'bg-[#212c26] text-[#c5d1c9] hover:bg-[#2a3730]'
                      }`}
                    >
                      <Info className="h-3 w-3" />
                      Notes
                    </button>
                  )}

                  {!failedOutcome && !selectedFailureMode && (
                    <button
                      type="button"
                      onClick={() => {
                        sfx.play('toggle');
                        setShowWhyTags((v) => !v);
                      }}
                      className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                        showWhyTags
                          ? 'bg-[#d96b52] font-semibold text-[#111614]'
                          : 'bg-[#212c26] text-[#c5d1c9] hover:bg-[#2a3730]'
                      }`}
                    >
                      <Tag className="h-3 w-3" />
                      Tag miss
                    </button>
                  )}
                </div>

                {showNotes && (current.causalAnalysis?.causalBreakdown ?? []).length > 0 && (
                  <ul className="kyoto-inset space-y-1 p-3 text-xs text-[#c5d1c9]">
                    {(current.causalAnalysis?.causalBreakdown ?? []).map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                )}

                {(failedOutcome || showWhyTags || Boolean(selectedFailureMode)) && (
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
                )}

                {(pending.length === 0 || justFinishedQueue) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[#7fb069]/18 px-3.5 py-2.5 text-xs">
                    <span className="flex items-center gap-1.5 font-semibold text-[#9ad082]">
                      <CheckCircle2 className="h-4 w-4" />
                      Cleared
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
