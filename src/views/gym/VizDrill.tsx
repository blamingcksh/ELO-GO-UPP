import React, { useEffect, useRef, useState } from 'react';
import { Chess, type Move, type Square } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../../components/ChessBoard';
import { SwipeNextPill } from '../../components/GestureControls';
import { InteractiveLinePlayer } from '../../components/InteractiveLinePlayer';
import { updateCalibration } from '../../db/database';
import { recordPillarEvidence } from '../../engine/learnerModel';
import { formatMove, formatUciMove, useNotationStyle } from '../../engine/notation';
import { applyUciMove, moveToUci } from '../../engine/physics';
import { judgeStandardPuzzleMove } from '../../engine/puzzleJudge';
import { sfx } from '../../engine/soundHaptics';
import { stockfish } from '../../engine/stockfish';
import { resolveGymCandidatePool, type GymPoolSource } from '../../engine/userGymPool';
import {
  buildBlindFinishChallenge,
  buildVizPrompt,
  type BlindFinishChallenge,
  type VizPromptKind,
} from '../../engine/vizPrompts';
import { useSwipe } from '../../hooks/useGestures';
import type { Color, CorpusItem, SkillProfileRecord } from '../../types';

interface VizDrillProps {
  libraryPool: CorpusItem[];
  userPool: CorpusItem[];
  poolSource: GymPoolSource;
  profile: SkillProfileRecord;
  onRefreshData: () => Promise<void>;
}

interface VizChallenge {
  kind: VizPromptKind;
  startFen: string;
  orientation: Color;
  moveLabels: Array<{
    prefix: string;
    san: string;
    move: Move;
    inCheck: boolean;
    isCheckmate: boolean;
  }>;
  pvUci: string[];
  targetSquares: Square[];
  prompt: string;
  proofShapes: DrawShape[];
  revealNote: string;
  finalFen: string;
  sourceMeta?: CorpusItem['gameMeta'];
}

const EMPTY_SHAPES: DrawShape[] = [];
const EMPTY_SQUARES: string[] = [];

async function buildVizChallenge(
  libraryPool: CorpusItem[],
  userPool: CorpusItem[],
  poolSource: GymPoolSource,
  targetPlyDepth: number,
  seenIds: Set<string>,
  roundIdx: number,
  preferredKinds?: VizPromptKind[]
): Promise<VizChallenge> {
  const basePool = resolveGymCandidatePool({
    libraryPool,
    userPool,
    source: poolSource,
    roundIdx,
    filter: (c) => c.pvUci.length >= 3,
  });
  const unseen = basePool.filter((c) => !seenIds.has(c.id));
  const activePool = unseen.length > 0 ? unseen : basePool;
  if (unseen.length === 0) {
    for (const item of basePool) seenIds.delete(item.id);
  }

  const chosen = activePool[Math.floor(Math.random() * activePool.length)];
  seenIds.add(chosen.id);

  const chess = new Chess(chosen.fen);
  const orientation = chess.turn() as Color;

  const sim = new Chess(chosen.fen);
  const moveLabels: VizChallenge['moveLabels'] = [];
  const pvUci: string[] = [];

  const steps = Math.max(3, Math.min(8, targetPlyDepth));

  for (let i = 0; i < steps; i++) {
    let uci = chosen.pvUci[i];
    if (!uci) {
      try {
        const res = await stockfish.analyze(sim.fen(), { depth: 8, multiPv: 1, movetime: 65 });
        uci = res.bestMove;
      } catch {
        uci = '';
      }
      if (!uci) {
        const legal = sim.moves({ verbose: true });
        if (legal.length === 0) break;
        uci = moveToUci(legal[0]);
      }
    }
    const moveNum = sim.moveNumber();
    const mv = applyUciMove(sim, uci);
    if (!mv) break;

    moveLabels.push({
      prefix: mv.color === 'w' ? `${moveNum}.` : i === 0 ? `${moveNum}...` : '',
      san: mv.san,
      move: mv,
      inCheck: sim.inCheck(),
      isCheckmate: sim.isCheckmate(),
    });
    pvUci.push(moveToUci(mv));
  }

  const finalFen = sim.fen();
  const q = buildVizPrompt({
    startFen: chosen.fen,
    finalFen,
    orientation,
    pvUci,
    roundIdx,
    preferredKinds,
  });

  return {
    kind: q.kind,
    startFen: chosen.fen,
    orientation,
    moveLabels,
    pvUci,
    targetSquares: q.targetSquares,
    prompt: q.prompt,
    proofShapes: q.proofShapes,
    revealNote: q.revealNote,
    finalFen,
    sourceMeta: chosen.gameMeta,
  };
}

export const VizDrill: React.FC<VizDrillProps> = ({
  libraryPool,
  userPool,
  poolSource,
  profile,
  onRefreshData,
}) => {
  const notationStyle = useNotationStyle();
  const [vizMode, setVizMode] = useState<'spot' | 'blind_finish'>('spot');
  const [viz, setViz] = useState<VizChallenge | null>(null);
  const [blindChallenge, setBlindChallenge] = useState<BlindFinishChallenge | null>(null);
  const [blindOrigin, setBlindOrigin] = useState<string | null>(null);
  const [blindDest, setBlindDest] = useState<string | null>(null);
  const [blindChecking, setBlindChecking] = useState(false);
  const [vizLoading, setVizLoading] = useState(false);
  const [vizRevealed, setVizRevealed] = useState(false);
  const [vizReplayFen, setVizReplayFen] = useState<string | null>(null);
  const [vizLastMove, setVizLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [vizReplayShapes, setVizReplayShapes] = useState<DrawShape[]>(EMPTY_SHAPES);
  const [vizStatus, setVizStatus] = useState<string | null>(null);
  const [vizStreak, setVizStreak] = useState(0);
  const [wrongSquare, setWrongSquare] = useState<string | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const roundRef = useRef(0);
  const loadedDepthRef = useRef(profile.calibration.vizPlyDepth);
  const loadedSourceRef = useRef<GymPoolSource>(poolSource);
  const activeRunIdRef = useRef(0);
  const judgeAbortRef = useRef<AbortController | null>(null);
  const rollingWindowRef = useRef<boolean[]>([]);
  const kindStatsRef = useRef<Partial<Record<VizPromptKind, { attempts: number; misses: number }>>>({});

  // Reset the 6-round rolling window whenever vizPlyDepth changes (auto or manual)
  // so old lower-depth solves can never trigger a second jump.
  useEffect(() => {
    rollingWindowRef.current = [];
  }, [profile.calibration.vizPlyDepth]);

  const recordRollingOutcome = async (hit: boolean) => {
    const next = [...rollingWindowRef.current, hit];
    if (next.length < 6) {
      rollingWindowRef.current = next;
      return;
    }
    const hits = next.filter(Boolean).length;
    if (hits >= 5 && profile.calibration.vizPlyDepth < 8) {
      const bumped = profile.calibration.vizPlyDepth + 1;
      loadedDepthRef.current = bumped;
      rollingWindowRef.current = [];
      setVizStreak(0);
      await updateCalibration({ vizPlyDepth: bumped });
    } else if (hits <= 3 && profile.calibration.vizPlyDepth > 3) {
      const lowered = profile.calibration.vizPlyDepth - 1;
      loadedDepthRef.current = lowered;
      rollingWindowRef.current = [];
      await updateCalibration({ vizPlyDepth: lowered });
    } else {
      rollingWindowRef.current = next.slice(-5);
    }
  };

  useEffect(() => {
    return () => {
      activeRunIdRef.current++;
      judgeAbortRef.current?.abort();
    };
  }, []);

  const loadNextBlind = (depth: number, sourceOverride: GymPoolSource = poolSource) => {
    activeRunIdRef.current++;
    judgeAbortRef.current?.abort();
    judgeAbortRef.current = null;
    loadedDepthRef.current = depth;
    loadedSourceRef.current = sourceOverride;
    setVizLoading(true);
    setVizRevealed(false);
    setBlindOrigin(null);
    setBlindDest(null);
    setBlindChecking(false);
    setVizReplayFen(null);
    setVizLastMove(undefined);
    setVizReplayShapes(EMPTY_SHAPES);
    setVizStatus(null);
    setWrongSquare(null);
    try {
      const basePool = resolveGymCandidatePool({
        libraryPool,
        userPool,
        source: sourceOverride,
        roundIdx: roundRef.current++,
        filter: (c) => c.pvUci.length >= 3,
      });
      const unseen = basePool.filter((c) => !seenIdsRef.current.has(c.id));
      const poolToUse = unseen.length > 0 ? unseen : basePool;
      if (unseen.length === 0) {
        for (const item of basePool) seenIdsRef.current.delete(item.id);
      }
      const targetPrefix = depth >= 6 ? 4 : 2;
      let built: BlindFinishChallenge | null = null;
      const shuffled = [...poolToUse].sort(() => Math.random() - 0.5);
      for (const item of shuffled.slice(0, 20)) {
        const cand = buildBlindFinishChallenge(item, targetPrefix);
        if (cand) {
          seenIdsRef.current.add(item.id);
          built = cand;
          break;
        }
      }
      if (!built) {
        for (const item of libraryPool) {
          const cand = buildBlindFinishChallenge(item, 2);
          if (cand) {
            built = cand;
            break;
          }
        }
      }
      setBlindChallenge(built);
    } finally {
      setVizLoading(false);
    }
  };

  const loadNextViz = async (depth: number, sourceOverride: GymPoolSource = poolSource) => {
    if (vizMode === 'blind_finish') {
      loadNextBlind(depth, sourceOverride);
      return;
    }
    loadedDepthRef.current = depth;
    loadedSourceRef.current = sourceOverride;
    setVizLoading(true);
    setVizRevealed(false);
    setVizReplayFen(null);
    setVizLastMove(undefined);
    setVizReplayShapes(EMPTY_SHAPES);
    setVizStatus(null);
    setWrongSquare(null);
    try {
      const preferredKinds = (Object.entries(kindStatsRef.current) as Array<
        [VizPromptKind, { attempts: number; misses: number }]
      >)
        .filter(([, st]) => st.attempts >= 1 && st.misses / st.attempts >= 0.4)
        .map(([k]) => k);
      const next = await buildVizChallenge(
        libraryPool,
        userPool,
        sourceOverride,
        depth,
        seenIdsRef.current,
        roundRef.current++,
        preferredKinds
      );
      setViz(next);
    } finally {
      setVizLoading(false);
    }
  };

  useEffect(() => {
    if (vizMode === 'blind_finish') {
      if (!blindChallenge && !vizLoading && (libraryPool.length > 0 || userPool.length > 0)) {
        loadNextBlind(profile.calibration.vizPlyDepth, poolSource);
      }
      return;
    }
    if (!viz && !vizLoading && (libraryPool.length > 0 || userPool.length > 0)) {
      loadNextViz(profile.calibration.vizPlyDepth, poolSource);
    }
  }, [libraryPool.length, userPool.length, vizMode]);

  useEffect(() => {
    const active = vizMode === 'blind_finish' ? blindChallenge : viz;
    if (
      active &&
      !vizRevealed &&
      !vizLoading &&
      (libraryPool.length > 0 || userPool.length > 0) &&
      loadedDepthRef.current !== profile.calibration.vizPlyDepth
    ) {
      loadNextViz(profile.calibration.vizPlyDepth, poolSource);
    }
  }, [profile.calibration.vizPlyDepth]);

  useEffect(() => {
    if (loadedSourceRef.current === poolSource) return;
    seenIdsRef.current.clear();
    roundRef.current = 0;
    loadNextViz(profile.calibration.vizPlyDepth, poolSource);
  }, [poolSource]);

  useEffect(() => {
    if (vizMode !== 'blind_finish' || !blindChallenge || vizRevealed) return;
    const controller = new AbortController();
    void stockfish.warmPosition(blindChallenge.hiddenFen, {
      depth: 15,
      multiPv: 4,
      movetime: 1400,
      signal: controller.signal,
    });
    return () => {
      controller.abort();
    };
  }, [vizMode, blindChallenge?.hiddenFen, vizRevealed]);

  const handleBlindSquareClick = async (sq: string) => {
    if (!blindChallenge || vizRevealed || blindChecking) return;
    if (!blindOrigin) {
      sfx.play('toggle');
      setBlindOrigin(sq);
      setBlindDest(null);
      return;
    }
    if (blindOrigin === sq) {
      sfx.play('toggle');
      setBlindOrigin(null);
      return;
    }

    const from = blindOrigin;
    const to = sq;
    const runId = ++activeRunIdRef.current;
    judgeAbortRef.current?.abort();
    const controller = new AbortController();
    judgeAbortRef.current = controller;

    setBlindDest(to);
    setBlindChecking(true);

    try {
      const sim = new Chess(blindChallenge.hiddenFen);
      const movingPiece = sim.get(from as Square);
      const isPromo =
        movingPiece?.type === 'p' &&
        ((movingPiece.color === 'w' && to[1] === '8') ||
          (movingPiece.color === 'b' && to[1] === '1'));

      let legalMv: Move | null = null;
      try {
        legalMv = sim.move(isPromo ? { from, to, promotion: 'q' } : { from, to });
      } catch {
        legalMv = null;
      }

      if (!legalMv) {
        sfx.play('wrong');
        setVizRevealed(true);
        setVizStreak(0);
        const expectedLabel = formatUciMove(
          blindChallenge.hiddenFen,
          blindChallenge.expectedFinishPv[0],
          notationStyle
        );
        setVizStatus(
          `Illegal in the pictured position (${from} → ${to}) · Winning move was ${expectedLabel}`
        );
        await recordRollingOutcome(false);
        await recordPillarEvidence('calculation', {
          solved: false,
          quality: 'fail',
          failureMode: 'Horizon Cut-off',
          source: 'drill',
          legacyDnaKey: 'plyDepth',
          legacyDelta: -10,
        });
        await onRefreshData();
        return;
      }

      const res = await judgeStandardPuzzleMove({
        fen: blindChallenge.hiddenFen,
        from,
        to,
        promotion: isPromo ? 'q' : undefined,
        sideToPlay: blindChallenge.hiddenTurn,
        activePv: blindChallenge.expectedFinishPv,
        pvStep: 0,
        pliesProved: 0,
        targetUserPlies: 1,
        toleranceWinPct: 3.0,
        startFen: blindChallenge.hiddenFen,
        canNudge: false,
        signal: controller.signal,
      });
      if (runId !== activeRunIdRef.current) return;

      if (res.outcome === 'engine_error') {
        setBlindOrigin(null);
        setBlindDest(null);
        setVizStatus(res.message);
        return;
      }

      setVizRevealed(true);
      const expectedLabel = formatUciMove(
        blindChallenge.hiddenFen,
        blindChallenge.expectedFinishPv[0],
        notationStyle
      );

      if (res.outcome === 'solved' || res.outcome === 'continue') {
        sfx.play('solve');
        setVizStreak((s) => s + 1);
        setVizStatus(
          `Exact blind finish! · ${formatMove(legalMv, { style: notationStyle })}`
        );
        await recordRollingOutcome(true);
        await recordPillarEvidence('calculation', {
          solved: true,
          quality: 'perfect',
          source: 'drill',
          legacyDnaKey: 'plyDepth',
          legacyDelta: 24,
        });
      } else {
        sfx.play('wrong');
        setVizStreak(0);
        setVizStatus(
          `Missed · ${formatMove(legalMv, { style: notationStyle })} (best was ${expectedLabel})`
        );
        await recordRollingOutcome(false);
        await recordPillarEvidence('calculation', {
          solved: false,
          quality: 'fail',
          failureMode: 'Horizon Cut-off',
          source: 'drill',
          legacyDnaKey: 'plyDepth',
          legacyDelta: -10,
        });
      }
      await onRefreshData();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (runId === activeRunIdRef.current) {
        setBlindOrigin(null);
        setBlindDest(null);
        setVizStatus('Engine busy — try again');
      }
    } finally {
      if (runId === activeRunIdRef.current) {
        setBlindChecking(false);
        judgeAbortRef.current = null;
      }
    }
  };

  const handleVizSquareClick = async (sq: string) => {
    if (!viz || vizRevealed) return;
    setVizRevealed(true);
    const hit = viz.targetSquares.includes(sq as Square);
    const prevKind = kindStatsRef.current[viz.kind] ?? { attempts: 0, misses: 0 };
    kindStatsRef.current[viz.kind] = {
      attempts: prevKind.attempts + 1,
      misses: prevKind.misses + (hit ? 0 : 1),
    };
    if (hit) {
      sfx.play('solve');
      setWrongSquare(null);
      setVizStreak((s) => s + 1);
      setVizStatus(`Exact · ${sq} — ${viz.revealNote}`);
      await recordRollingOutcome(true);
      await recordPillarEvidence('calculation', {
        solved: true,
        quality: 'good',
        source: 'drill',
        legacyDnaKey: 'plyDepth',
        legacyDelta: 20,
      });
    } else {
      sfx.play('wrong');
      setWrongSquare(sq);
      setVizStreak(0);
      setVizStatus(`Missed · tapped ${sq} (${viz.revealNote})`);
      await recordRollingOutcome(false);
      await recordPillarEvidence('calculation', {
        solved: false,
        quality: 'fail',
        failureMode: 'Horizon Cut-off',
        source: 'drill',
        legacyDnaKey: 'plyDepth',
        legacyDelta: -10,
      });
    }
    await onRefreshData();
  };

  const vizSwipe = useSwipe({
    onSwipeLeft: () => loadNextViz(profile.calibration.vizPlyDepth),
    disabled: vizLoading,
  });

  const vizModeBar = (
    <div className="inline-flex rounded-full bg-[#111614] p-0.5 text-[11px]">
      <button
        type="button"
        onClick={() => {
          if (vizMode === 'spot') return;
          sfx.play('toggle');
          setVizMode('spot');
          setVizRevealed(false);
          setVizStatus(null);
        }}
        className={`rounded-full px-3 py-1 font-medium transition cursor-pointer ${
          vizMode === 'spot' ? 'bg-[#7fb069] font-semibold text-[#111614]' : 'text-[#a8b5ac] hover:text-[#e8ece6]'
        }`}
      >
        Spot Square
      </button>
      <button
        type="button"
        onClick={() => {
          if (vizMode === 'blind_finish') return;
          sfx.play('toggle');
          setVizMode('blind_finish');
          setVizRevealed(false);
          setVizStatus(null);
        }}
        className={`rounded-full px-3 py-1 font-medium transition cursor-pointer ${
          vizMode === 'blind_finish' ? 'bg-[#7fb069] font-semibold text-[#111614]' : 'text-[#a8b5ac] hover:text-[#e8ece6]'
        }`}
      >
        Blind Finish
      </button>
    </div>
  );

  if (vizMode === 'blind_finish') {
    if (!blindChallenge) {
      return (
        <div className="flex h-64 items-center justify-center">
          <div className="h-2.5 w-2.5 rounded-full bg-[#7fb069] animate-ping" />
        </div>
      );
    }

    const fullPv = [...blindChallenge.prefixUci, ...blindChallenge.expectedFinishPv];
    const blindShapes: DrawShape[] = vizRevealed
      ? vizReplayShapes
      : blindOrigin && blindDest
        ? [{ orig: blindOrigin as Key, dest: blindDest as Key, brush: 'yellow' }]
        : blindOrigin
          ? [{ orig: blindOrigin as Key, brush: 'yellow' }]
          : EMPTY_SHAPES;

    return (
      <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
        <div className="flex w-full flex-col items-center">
          <ChessBoard
            fen={vizRevealed ? (vizReplayFen ?? blindChallenge.hiddenFen) : blindChallenge.startFen}
            orientation={blindChallenge.orientation}
            mode={vizRevealed || blindChecking ? 'viewOnly' : 'selectSquare'}
            fogMode={vizRevealed ? 'none' : profile.calibration.vizFogMode}
            lastMove={vizRevealed ? vizLastMove : undefined}
            shapes={blindShapes}
            onSquareClick={handleBlindSquareClick}
            sizeClass="w-full max-w-[540px]"
          />
        </div>

        <div
          {...vizSwipe.bind}
          className="kyoto-surface swipe-surface flex min-w-0 flex-col justify-between gap-5 p-5 transition-transform duration-75"
          style={{
            transform: vizSwipe.dragX < 0 ? `translateX(${vizSwipe.dragX * 0.25}px)` : undefined,
          }}
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {vizModeBar}
              <span className="font-mono text-xs text-[#a8b5ac]">Streak {vizStreak}</span>
            </div>

            {!vizRevealed ? (
              <>
                <div className="flex flex-wrap gap-2">
                  {blindChallenge.moveLabels.map((m, idx) => (
                    <span
                      key={idx}
                      className="kyoto-inset whitespace-nowrap px-3.5 py-2 font-mono text-sm font-semibold text-[#e8ece6]"
                    >
                      {m.prefix && <span className="mr-1.5 text-[#85948b]">{m.prefix}</span>}
                      {formatMove(m.move, {
                        style: notationStyle,
                        inCheck: m.inCheck,
                        isCheckmate: m.isCheckmate,
                      })}
                    </span>
                  ))}
                </div>
                <div className="text-xs text-[#a8b5ac]">
                  {blindOrigin
                    ? `From ${blindOrigin} — tap target`
                    : `${blindChallenge.hiddenTurn === 'w' ? 'White' : 'Black'} · tap origin → target`}
                </div>
              </>
            ) : (
              <InteractiveLinePlayer
                key={fullPv.join(',')}
                baseFen={blindChallenge.startFen}
                pvUci={fullPv}
                initialStep={blindChallenge.prefixUci.length}
                label="Replay line"
                tone={vizStatus?.startsWith('Exact') ? 'good' : 'danger'}
                onStepChange={(step) => {
                  setVizReplayFen(step.fen);
                  setVizLastMove(step.lastMove);
                  setVizReplayShapes(step.nextArrow ? [step.nextArrow] : EMPTY_SHAPES);
                }}
              />
            )}

            {blindChecking && (
              <div className="flex items-center gap-2 text-xs text-[#d4b483]">
                <span className="h-1.5 w-1.5 rounded-full bg-[#d4b483] animate-ping" />
                Checking...
              </div>
            )}

            {vizStatus && (
              <div
                className={`rounded-xl px-3.5 py-2.5 text-xs font-medium ${
                  vizStatus.startsWith('Exact')
                    ? 'bg-[#7fb069]/18 text-[#9ad082]'
                    : 'bg-[#d96b52]/18 text-[#f08c75]'
                }`}
              >
                {vizStatus}
              </div>
            )}
          </div>

          <SwipeNextPill
            label={vizLoading ? 'Loading...' : undefined}
            disabled={vizLoading}
            onNext={() => loadNextBlind(profile.calibration.vizPlyDepth)}
          />
        </div>
      </div>
    );
  }

  if (!viz) {
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-2.5 w-2.5 rounded-full bg-[#7fb069] animate-ping" />
      </div>
    );
  }

  const showTargetHighlights = vizRevealed && (!vizReplayFen || vizReplayFen === viz.finalFen);
  const boardShapes = vizRevealed
    ? [
        ...vizReplayShapes,
        ...(showTargetHighlights ? viz.proofShapes : EMPTY_SHAPES),
        ...(showTargetHighlights && wrongSquare
          ? [{ orig: wrongSquare as Key, brush: 'red' as const }]
          : []),
      ]
    : EMPTY_SHAPES;

  return (
    <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
      <div className="flex w-full flex-col items-center">
        <ChessBoard
          fen={vizRevealed ? (vizReplayFen ?? viz.finalFen) : viz.startFen}
          orientation={viz.orientation}
          mode={vizRevealed ? 'viewOnly' : 'selectSquare'}
          fogMode={vizRevealed ? 'none' : profile.calibration.vizFogMode}
          lastMove={vizRevealed ? vizLastMove : undefined}
          shapes={boardShapes}
          highlightedSquares={showTargetHighlights ? viz.targetSquares : EMPTY_SQUARES}
          onSquareClick={handleVizSquareClick}
          sizeClass="w-full max-w-[540px]"
        />
      </div>

      <div
        {...vizSwipe.bind}
        className="kyoto-surface swipe-surface flex min-w-0 flex-col justify-between gap-5 p-5 transition-transform duration-75"
        style={{
          transform: vizSwipe.dragX < 0 ? `translateX(${vizSwipe.dragX * 0.25}px)` : undefined,
        }}
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {vizModeBar}
            <span className="shrink-0 font-mono text-xs text-[#a8b5ac]">{vizStreak}/2</span>
          </div>
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-base font-semibold text-[#e8ece6]">{viz.prompt}</span>
            {viz.sourceMeta && (
              <span
                title={`From your game vs ${viz.sourceMeta.opponent}`}
                className="inline-flex items-center rounded-full bg-[#212c26] px-2.5 py-0.5 text-[10px] font-medium text-[#d4b483]"
              >
                M{viz.sourceMeta.moveNumber}
              </span>
            )}
          </div>

          {!vizRevealed ? (
            <div className="flex flex-wrap gap-2">
              {viz.moveLabels.map((m, idx) => (
                <span
                  key={idx}
                  className="kyoto-inset whitespace-nowrap px-3.5 py-2 font-mono text-sm font-semibold text-[#e8ece6]"
                >
                  {m.prefix && <span className="mr-1.5 text-[#85948b]">{m.prefix}</span>}
                  {formatMove(m.move, {
                    style: notationStyle,
                    inCheck: m.inCheck,
                    isCheckmate: m.isCheckmate,
                  })}
                </span>
              ))}
            </div>
          ) : (
            <InteractiveLinePlayer
              baseFen={viz.startFen}
              pvUci={viz.pvUci}
              initialStep={viz.pvUci.length}
              label="Replay line"
              tone="brass"
              onStepChange={(step) => {
                setVizReplayFen(step.fen);
                setVizLastMove(step.lastMove);
                setVizReplayShapes(step.nextArrow ? [step.nextArrow] : EMPTY_SHAPES);
              }}
            />
          )}

          {vizStatus && (
            <div
              className={`rounded-xl px-3.5 py-2.5 text-xs font-medium ${
                vizStatus.startsWith('Exact')
                  ? 'bg-[#7fb069]/18 text-[#9ad082]'
                  : 'bg-[#d96b52]/18 text-[#f08c75]'
              }`}
            >
              {vizStatus}
            </div>
          )}
        </div>

        <SwipeNextPill
          label={vizLoading ? 'Loading...' : undefined}
          disabled={vizLoading}
          onNext={() => loadNextViz(profile.calibration.vizPlyDepth)}
        />
      </div>
    </div>
  );
};
