import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Move } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../../components/ChessBoard';
import { SwipeNextPill, SwipeVerdictRail } from '../../components/GestureControls';
import { InteractiveLinePlayer } from '../../components/InteractiveLinePlayer';
import { BAIT_DRILLS } from '../../data/tacticsCorpus';
import { updateCalibration } from '../../db/database';
import { recordPillarEvidence } from '../../engine/learnerModel';
import {
  generateBaitChallenge,
  type DynamicBaitChallenge,
} from '../../engine/baitGenerator';
import { maiaEngine } from '../../engine/maiaEngine';
import {
  formatMove,
  formatUciMove,
  localizeChessText,
  useNotationStyle,
} from '../../engine/notation';
import { applyUciMove, oppositeColor } from '../../engine/physics';
import { judgeBaitRefutationMove, judgeStandardPuzzleMove } from '../../engine/puzzleJudge';
import { playChessMoveSound, sfx } from '../../engine/soundHaptics';
import { isConstrainedMobileDevice, stockfish } from '../../engine/stockfish';
import type { GymPoolSource } from '../../engine/userGymPool';
import { useSwipe } from '../../hooks/useGestures';
import type { Color, CorpusItem, GameRecord, SkillProfileRecord } from '../../types';

interface BaitDrillProps {
  libraryPool: CorpusItem[];
  userPool: CorpusItem[];
  userBaits: DynamicBaitChallenge[];
  poolSource: GymPoolSource;
  profile: SkillProfileRecord;
  userElo?: number | null;
  eloSource?: GameRecord['source'] | null;
  onRefreshData: () => Promise<void>;
}

const EMPTY_SHAPES: DrawShape[] = [];

type BaitStatusState =
  | null
  | { kind: 'timeout' }
  | { kind: 'right_trap' }
  | { kind: 'real' }
  | { kind: 'wrong_verdict' }
  | { kind: 'out_of_tries' }
  | { kind: 'wrong_move'; move: Move }
  | { kind: 'refuted' }
  | { kind: 'beat_nudge'; move: Move }
  | { kind: 'beat_solved' }
  | { kind: 'engine_error'; message: string }
  | { kind: 'continue'; move: Move; inCheck: boolean };

export const BaitDrill: React.FC<BaitDrillProps> = ({
  libraryPool,
  userPool,
  userBaits,
  poolSource,
  profile,
  userElo,
  eloSource,
  onRefreshData,
}) => {
  const notationStyle = useNotationStyle();
  const [bait, setBait] = useState<DynamicBaitChallenge | null>(null);
  const [loading, setLoading] = useState(false);
  const [roundCount, setRoundCount] = useState(1);
  const [modeFilter, setModeFilter] = useState<'all' | 'trap_or_real' | 'beat_good_move'>('all');
  const [beatNudged, setBeatNudged] = useState(false);

  const [baitPhase, setBaitPhase] = useState<'VERDICT' | 'PROVE_REFUTE' | 'DONE'>('VERDICT');
  const [baitFen, setBaitFen] = useState<string>(new Chess().fen());
  const [baitLastMove, setBaitLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [baitReplayShapes, setBaitReplayShapes] = useState<DrawShape[]>(EMPTY_SHAPES);
  const [expectedPv, setExpectedPv] = useState<string[]>([]);
  const [baitRefuteStep, setBaitRefuteStep] = useState(0);
  const [baitWrongCount, setBaitWrongCount] = useState(0);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const [snapVersion, setSnapVersion] = useState(0);
  const [baitStreak, setBaitStreak] = useState(0);
  const [boardOrientation, setBoardOrientation] = useState<Color>('w');
  const [baitTimeLeft, setBaitTimeLeft] = useState(profile.calibration.baitSeconds);
  const [baitStatusState, setBaitStatusState] = useState<BaitStatusState>(null);

  const finishedRef = useRef(false);
  const verdictLockedRef = useRef(false);
  const lastTickRef = useRef<number | null>(null);
  const replySoundTimerRef = useRef<number | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const roundIdxRef = useRef(0);
  const loadedSourceRef = useRef<GymPoolSource>(poolSource);
  const loadedFilterRef = useRef<'all' | 'trap_or_real' | 'beat_good_move'>(modeFilter);
  const activeRunIdRef = useRef(0);
  const judgeAbortRef = useRef<AbortController | null>(null);
  const prefetchQueueRef = useRef<DynamicBaitChallenge[]>([]);
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const prefetchGenRef = useRef(0);
  const timeoutStreakRef = useRef(0);
  const fastSolveStreakRef = useRef(0);
  const prefetchCap = isConstrainedMobileDevice() ? 1 : 2;

  const cancelPrefetch = () => {
    prefetchGenRef.current++;
    prefetchAbortRef.current?.abort();
    prefetchAbortRef.current = null;
    prefetchQueueRef.current = [];
  };

  const adaptBaitSeconds = async (kind: 'timeout' | 'fast' | 'normal') => {
    if (kind === 'timeout') {
      fastSolveStreakRef.current = 0;
      timeoutStreakRef.current++;
      if (timeoutStreakRef.current >= 2 && profile.calibration.baitSeconds < 16) {
        timeoutStreakRef.current = 0;
        await updateCalibration({ baitSeconds: Math.min(16, profile.calibration.baitSeconds + 2) });
      }
    } else if (kind === 'fast') {
      timeoutStreakRef.current = 0;
      fastSolveStreakRef.current++;
      if (fastSolveStreakRef.current >= 4 && profile.calibration.baitSeconds > 6) {
        fastSolveStreakRef.current = 0;
        await updateCalibration({ baitSeconds: Math.max(6, profile.calibration.baitSeconds - 1) });
      }
    } else {
      timeoutStreakRef.current = 0;
    }
  };

  const fillPrefetch = (
    src: GymPoolSource,
    flt: 'all' | 'trap_or_real' | 'beat_good_move'
  ) => {
    if (prefetchQueueRef.current.length >= prefetchCap || prefetchAbortRef.current) return;
    if (libraryPool.length === 0 && userBaits.length === 0 && BAIT_DRILLS.length === 0) return;
    const gen = ++prefetchGenRef.current;
    const controller = new AbortController();
    prefetchAbortRef.current = controller;
    const idx = roundIdxRef.current++;
    void generateBaitChallenge({
      libraryPool,
      userPool,
      userBaits,
      curatedBaits: BAIT_DRILLS,
      source: src,
      roundIdx: idx,
      seenIds: seenIdsRef.current,
      modeFilter: flt,
      userElo,
      eloSource,
      maiaPredictor: maiaEngine.isReady()
        ? (fen, eloSelf, eloOppo) => maiaEngine.predict(fen, eloSelf, eloOppo)
        : undefined,
      signal: controller.signal,
    })
      .then((item) => {
        if (controller.signal.aborted || gen !== prefetchGenRef.current) return;
        prefetchQueueRef.current.push(item);
      })
      .catch(() => undefined)
      .finally(() => {
        if (gen === prefetchGenRef.current) {
          prefetchAbortRef.current = null;
        }
      });
  };

  useEffect(() => {
    return () => {
      activeRunIdRef.current++;
      judgeAbortRef.current?.abort();
      cancelPrefetch();
      if (replySoundTimerRef.current !== null) {
        window.clearTimeout(replySoundTimerRef.current);
      }
    };
  }, []);

  const loadNextBait = async (
    sourceOverride: GymPoolSource = poolSource,
    filterOverride: 'all' | 'trap_or_real' | 'beat_good_move' = modeFilter
  ) => {
    const contextChanged =
      loadedSourceRef.current !== sourceOverride || loadedFilterRef.current !== filterOverride;
    if (contextChanged) {
      cancelPrefetch();
    }
    activeRunIdRef.current++;
    judgeAbortRef.current?.abort();
    judgeAbortRef.current = null;
    loadedSourceRef.current = sourceOverride;
    loadedFilterRef.current = filterOverride;
    finishedRef.current = false;
    verdictLockedRef.current = false;
    lastTickRef.current = null;
    setCheckingEngine(false);
    setBeatNudged(false);
    setBaitPhase('VERDICT');
    setBaitLastMove(undefined);
    setBaitReplayShapes(EMPTY_SHAPES);
    setBaitRefuteStep(0);
    setBaitWrongCount(0);
    setBaitStatusState(null);
    setBaitTimeLeft(profile.calibration.baitSeconds);

    const applyNext = (next: DynamicBaitChallenge, roundNumber: number) => {
      setBait(next);
      setBaitFen(next.fen);
      setBoardOrientation(new Chess(next.fen).turn() as Color);
      setExpectedPv(next.betterPvUci ?? next.refutationPvUci);
      if (next.kind === 'beat_good_move') {
        setBaitPhase('PROVE_REFUTE');
      }
      setRoundCount(roundNumber);
    };

    const prefetched = !contextChanged ? prefetchQueueRef.current.shift() : undefined;
    if (prefetched) {
      applyNext(prefetched, roundCount + 1);
      fillPrefetch(sourceOverride, filterOverride);
      return;
    }

    setLoading(true);
    try {
      const idx = roundIdxRef.current++;
      const next = await generateBaitChallenge({
        libraryPool,
        userPool,
        userBaits,
        curatedBaits: BAIT_DRILLS,
        source: sourceOverride,
        roundIdx: idx,
        seenIds: seenIdsRef.current,
        modeFilter: filterOverride,
        userElo,
        eloSource,
        maiaPredictor: maiaEngine.isReady()
          ? (fen, eloSelf, eloOppo) => maiaEngine.predict(fen, eloSelf, eloOppo)
          : undefined,
      });
      applyNext(next, idx + 1);
      fillPrefetch(sourceOverride, filterOverride);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!bait && !loading) {
      loadNextBait(poolSource);
    }
  }, [libraryPool.length, userPool.length, userBaits.length]);

  useEffect(() => {
    if (loadedSourceRef.current === poolSource) return;
    seenIdsRef.current.clear();
    roundIdxRef.current = 0;
    loadNextBait(poolSource);
  }, [poolSource]);

  // Pure countdown interval — paused while loading or checking engine
  useEffect(() => {
    if (!bait || loading || baitPhase === 'DONE' || checkingEngine) return;
    const id = window.setInterval(() => {
      setBaitTimeLeft((t) => (t <= 1 ? 0 : t - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [bait?.id, loading, baitPhase, checkingEngine]);

  // Audio ticks & timeout handling outside state updaters (StrictMode safe)
  useEffect(() => {
    if (!bait || loading || baitPhase === 'DONE' || checkingEngine) return;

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
        await adaptBaitSeconds('timeout');
        await recordPillarEvidence('impulseControl', {
          solved: false,
          quality: 'fail',
          failureMode: 'Hope Chess',
          source: 'drill',
          legacyDnaKey: 'baitResistance',
          legacyDelta: -10,
        });
        await onRefreshData();
      })();
    }
  }, [baitTimeLeft, loading, baitPhase, bait?.id, checkingEngine]);

  const handleBaitVerdict = async (claimSound: boolean) => {
    if (!bait || loading || baitPhase !== 'VERDICT' || finishedRef.current || verdictLockedRef.current) {
      return;
    }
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
        await adaptBaitSeconds(baitTimeLeft >= profile.calibration.baitSeconds * 0.5 ? 'fast' : 'normal');
        await recordPillarEvidence('impulseControl', {
          solved: true,
          quality: 'good',
          source: 'drill',
          legacyDnaKey: 'baitResistance',
          legacyDelta: 18,
        });
        await onRefreshData();
      }
    } else {
      finishedRef.current = true;
      sfx.play('wrong');
      setBaitStreak(0);
      setBaitPhase('DONE');
      setBaitStatusState({ kind: 'wrong_verdict' });
      await recordPillarEvidence('impulseControl', {
        solved: false,
        quality: 'fail',
        failureMode: 'Hope Chess',
        source: 'drill',
        legacyDnaKey: 'baitResistance',
        legacyDelta: -12,
      });
      await onRefreshData();
    }
  };

  useEffect(() => {
    if (!bait || baitPhase !== 'PROVE_REFUTE') return;
    const controller = new AbortController();
    void stockfish.warmPosition(baitFen, {
      depth: 15,
      multiPv: 4,
      movetime: 1400,
      signal: controller.signal,
    });
    return () => {
      controller.abort();
    };
  }, [bait?.id, baitPhase, baitFen]);

  const handleBaitRefuteMove = async (from: string, to: string, promotion?: string) => {
    if (!bait || baitPhase !== 'PROVE_REFUTE' || checkingEngine || finishedRef.current) {
      setSnapVersion((v) => v + 1);
      return;
    }

    const runId = ++activeRunIdRef.current;
    judgeAbortRef.current?.abort();
    const controller = new AbortController();
    judgeAbortRef.current = controller;

    setCheckingEngine(true);
    try {
      if (bait.kind === 'beat_good_move') {
        const beatPv = bait.betterPvUci ?? bait.refutationPvUci;
        const attemptedUci = `${from}${to}${promotion ?? ''}`;
        if (attemptedUci === bait.temptingUci && !beatNudged) {
          const tempC = new Chess(baitFen);
          let tm: Move | null = null;
          try {
            tm = tempC.move(promotion ? { from, to, promotion } : { from, to });
          } catch {
            tm = null;
          }
          if (tm) {
            sfx.play('toggle');
            setSnapVersion((v) => v + 1);
            setBeatNudged(true);
            setBaitStatusState({ kind: 'beat_nudge', move: tm });
            return;
          }
        }
        const res = await judgeStandardPuzzleMove({
          fen: baitFen,
          from,
          to,
          promotion,
          sideToPlay: boardOrientation,
          activePv: beatPv,
          pvStep: 0,
          pliesProved: 0,
          targetUserPlies: 1,
          toleranceWinPct: 2.5,
          startFen: bait.fen,
          canNudge: false,
          signal: controller.signal,
        });
        if (runId !== activeRunIdRef.current) return;
        if (res.outcome === 'illegal') {
          setSnapVersion((v) => v + 1);
          return;
        }
        if (res.outcome === 'engine_error') {
          setSnapVersion((v) => v + 1);
          setBaitStatusState({ kind: 'engine_error', message: res.message });
          return;
        }
        if (res.outcome === 'wrong' || res.outcome === 'playable') {
          sfx.play('wrong');
          setSnapVersion((v) => v + 1);
          const nextWrong = baitWrongCount + 1;
          setBaitWrongCount(nextWrong);
          if (nextWrong >= 2) {
            finishedRef.current = true;
            setBaitStreak(0);
            setBaitPhase('DONE');
            setBaitStatusState({ kind: 'out_of_tries' });
            await recordPillarEvidence('impulseControl', {
              solved: false,
              quality: 'fail',
              failureMode: 'Hope Chess',
              source: 'drill',
              legacyDnaKey: 'baitResistance',
              legacyDelta: -12,
            });
            await onRefreshData();
          } else {
            setBaitStatusState({ kind: 'wrong_move', move: res.move });
            await recordPillarEvidence('impulseControl', {
              solved: false,
              quality: 'hard',
              failureMode: 'Hope Chess',
              source: 'drill',
              countAttempt: false,
              legacyDnaKey: 'baitResistance',
              legacyDelta: -4,
            });
          }
          return;
        }
        finishedRef.current = true;
        playChessMoveSound(res.move, res.inCheck);
        window.setTimeout(() => sfx.play('solve'), 120);
        setBaitStreak((s) => s + 1);
        setBaitFen(res.nextFen);
        setBaitLastMove(res.lastMove);
        setBaitPhase('DONE');
        setBaitStatusState({ kind: 'beat_solved' });
        await recordPillarEvidence('impulseControl', {
          solved: true,
          quality: 'perfect',
          source: 'drill',
          legacyDnaKey: 'baitResistance',
          legacyDelta: 26,
        });
        await onRefreshData();
        return;
      }

      const res = await judgeBaitRefutationMove({
        fen: baitFen,
        from,
        to,
        promotion,
        expectedPv,
        step: baitRefuteStep,
        signal: controller.signal,
      });
      if (runId !== activeRunIdRef.current) return;

      if (res.outcome === 'illegal') {
        setSnapVersion((v) => v + 1);
        return;
      }
      if (res.outcome === 'engine_error') {
        setSnapVersion((v) => v + 1);
        setBaitStatusState({ kind: 'engine_error', message: res.message });
        return;
      }

      if (res.outcome === 'wrong') {
        sfx.play('wrong');
        setSnapVersion((v) => v + 1);
        const nextWrong = baitWrongCount + 1;
        setBaitWrongCount(nextWrong);
        await recordPillarEvidence('impulseControl', {
          solved: false,
          quality: 'fail',
          failureMode: 'Hope Chess',
          source: 'drill',
          legacyDnaKey: 'baitResistance',
          legacyDelta: -6,
        });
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
        await recordPillarEvidence('impulseControl', {
          solved: true,
          quality: 'perfect',
          source: 'drill',
          legacyDnaKey: 'baitResistance',
          legacyDelta: 24,
        });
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
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (runId === activeRunIdRef.current) {
        setSnapVersion((v) => v + 1);
        setBaitStatusState({ kind: 'engine_error', message: 'Engine busy — try again' });
      }
    } finally {
      if (runId === activeRunIdRef.current) {
        setCheckingEngine(false);
        judgeAbortRef.current = null;
      }
    }
  };

  const baitSwipe = useSwipe({
    onSwipeLeft: () => {
      if (loading) return;
      if (baitPhase === 'VERDICT') handleBaitVerdict(false);
      else if (baitPhase === 'DONE') loadNextBait();
    },
    onSwipeRight: () => {
      if (loading) return;
      if (baitPhase === 'VERDICT') handleBaitVerdict(true);
    },
    disabled: baitPhase === 'PROVE_REFUTE' || loading,
  });

  const baitArrow = useMemo<DrawShape[]>(
    () =>
      bait
        ? [
            {
              orig: bait.temptingUci.slice(0, 2) as DrawShape['orig'],
              dest: bait.temptingUci.slice(2, 4) as DrawShape['dest'],
              brush: 'yellow',
            },
          ]
        : EMPTY_SHAPES,
    [bait?.temptingUci]
  );

  const baitTurn = useMemo(
    () => (bait ? (new Chess(bait.fen).turn() as Color) : 'w'),
    [bait?.fen]
  );
  const temptingMoveLabel = useMemo(
    () => (bait ? formatUciMove(bait.fen, bait.temptingUci, notationStyle) : ''),
    [bait?.fen, bait?.temptingUci, notationStyle]
  );
  const replayPv = useMemo(
    () =>
      !bait
        ? []
        : bait.isSound
          ? bait.refutationPvUci
          : [bait.temptingUci, ...bait.refutationPvUci],
    [bait?.isSound, bait?.temptingUci, bait?.refutationPvUci]
  );
  const localizePv = useMemo(
    () =>
      !bait
        ? []
        : bait.isSound
          ? bait.refutationPvUci.length > 0
            ? bait.refutationPvUci
            : [bait.temptingUci]
          : [bait.temptingUci, ...bait.refutationPvUci],
    [bait?.isSound, bait?.temptingUci, bait?.refutationPvUci]
  );
  const displayTitle = useMemo(
    () => (bait ? localizeChessText(bait.title, bait.fen, localizePv, notationStyle) : ''),
    [bait?.title, bait?.fen, localizePv, notationStyle]
  );
  const displayExplanation = useMemo(
    () => (bait ? localizeChessText(bait.explanation, bait.fen, localizePv, notationStyle) : ''),
    [bait?.explanation, bait?.fen, localizePv, notationStyle]
  );

  if (!bait) {
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-2.5 w-2.5 rounded-full bg-[#7fb069] animate-ping" />
      </div>
    );
  }

  const baitStatus = !baitStatusState
    ? null
    : baitStatusState.kind === 'timeout'
      ? displayExplanation
      : baitStatusState.kind === 'right_trap'
        ? 'Trap — punish it'
        : baitStatusState.kind === 'real'
          ? `Real · ${displayExplanation}`
          : baitStatusState.kind === 'wrong_verdict'
            ? `Wrong · ${displayExplanation}`
            : baitStatusState.kind === 'out_of_tries'
              ? 'Out of tries'
              : baitStatusState.kind === 'wrong_move'
                ? `${formatMove(baitStatusState.move, { style: notationStyle })} (1 try left)`
                : baitStatusState.kind === 'refuted'
                  ? `Punished · ${displayExplanation}`
                  : baitStatusState.kind === 'beat_nudge'
                    ? `${formatMove(baitStatusState.move, { style: notationStyle })} — find stronger`
                    : baitStatusState.kind === 'beat_solved'
                      ? `Crushed · ${displayExplanation}`
                      : baitStatusState.kind === 'engine_error'
                        ? baitStatusState.message
                        : `${formatMove(baitStatusState.move, { style: notationStyle, inCheck: baitStatusState.inCheck })}`;

  const baitStatusTone =
    baitStatusState?.kind === 'real' ||
    baitStatusState?.kind === 'refuted' ||
    baitStatusState?.kind === 'beat_solved'
      ? 'bg-[#7fb069]/18 text-[#9ad082]'
      : baitStatusState?.kind === 'right_trap' ||
          baitStatusState?.kind === 'continue' ||
          baitStatusState?.kind === 'beat_nudge' ||
          baitStatusState?.kind === 'engine_error'
        ? 'bg-[#d4b483]/18 text-[#d4b483]'
        : 'bg-[#d96b52]/18 text-[#f08c75]';

  return (
    <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
      <div className="flex w-full flex-col items-center">
        <ChessBoard
          fen={baitFen}
          orientation={boardOrientation}
          mode={baitPhase === 'PROVE_REFUTE' && !checkingEngine ? 'play' : 'viewOnly'}
          lastMove={baitPhase === 'VERDICT' ? undefined : baitLastMove}
          shapes={
            baitPhase === 'VERDICT' || (bait.kind === 'beat_good_move' && baitPhase === 'PROVE_REFUTE')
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
        className="kyoto-surface swipe-surface flex min-w-0 flex-col justify-between gap-5 p-5 transition-transform duration-75"
        style={{
          transform: baitSwipe.dragX !== 0 ? `translateX(${baitSwipe.dragX * 0.2}px)` : undefined,
        }}
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-full bg-[#111614] p-0.5 text-[11px]">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'trap_or_real', label: 'Trap / Real' },
                  { id: 'beat_good_move', label: 'Beat Good' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    if (modeFilter === opt.id) return;
                    sfx.play('toggle');
                    setModeFilter(opt.id);
                    loadNextBait(poolSource, opt.id);
                  }}
                  className={`rounded-full px-3 py-1 font-medium transition cursor-pointer ${
                    modeFilter === opt.id ? 'bg-[#7fb069] font-semibold text-[#111614]' : 'text-[#a8b5ac] hover:text-[#e8ece6]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {baitStreak > 0 && (
                <span className="rounded-full bg-[#7fb069]/18 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#9ad082]">
                  {baitStreak}🔥
                </span>
              )}
              <span className="font-mono text-[11px] text-[#85948b]">#{roundCount}</span>
              <span className="rounded-full bg-[#d4b483]/18 px-3 py-1 font-mono text-xs font-semibold text-[#d4b483]">
                {baitTimeLeft}s
              </span>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-lg font-semibold text-[#e8ece6]">
                {baitPhase === 'VERDICT' ? bait.neutralPrompt : displayTitle}
              </span>
              {bait.sourceMeta && (
                <span
                  title={`From your game vs ${bait.sourceMeta.opponent}`}
                  className="rounded-full bg-[#212c26] px-2.5 py-0.5 text-[10px] font-medium text-[#d4b483]"
                >
                  M{bait.sourceMeta.moveNumber}
                </span>
              )}
            </div>
            <div className="kyoto-inset inline-flex items-center gap-2 px-3.5 py-2">
              <span
                className={`h-2.5 w-2.5 rounded-full ring-1 ring-white/25 ${
                  baitTurn === 'w' ? 'bg-[#e8ece6]' : 'bg-[#18201c]'
                }`}
              />
              <span className="font-mono text-base font-semibold text-[#d4b483]">
                {temptingMoveLabel}
              </span>
            </div>
          </div>

          {baitPhase === 'VERDICT' && (
            <SwipeVerdictRail
              disabled={loading}
              onSound={() => handleBaitVerdict(true)}
              onRefute={() => handleBaitVerdict(false)}
            />
          )}

          {checkingEngine && (
            <div className="flex items-center gap-2 text-xs text-[#d4b483]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#d4b483] animate-ping" />
              Checking...
            </div>
          )}

          {baitStatus && (
            <div className={`rounded-xl px-3.5 py-2.5 text-xs ${baitStatusTone}`}>
              {baitStatus}
            </div>
          )}

          {baitPhase === 'DONE' && (
            <InteractiveLinePlayer
              baseFen={bait.fen}
              pvUci={replayPv}
              initialStep={bait.isSound ? 1 : 2}
              label={bait.isSound ? 'Why it works' : 'Refutation'}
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
          <SwipeNextPill
            label={loading ? 'Loading...' : undefined}
            disabled={loading}
            onNext={() => loadNextBait()}
          />
        )}
      </div>
    </div>
  );
};
