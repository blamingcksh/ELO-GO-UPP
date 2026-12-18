import React, { useEffect, useRef, useState } from 'react';
import { Chess, type Move, type Square } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../../components/ChessBoard';
import { SwipeNextPill } from '../../components/GestureControls';
import { InteractiveLinePlayer } from '../../components/InteractiveLinePlayer';
import { updateCalibration, updateSkillDna } from '../../db/database';
import { formatMove, useNotationStyle } from '../../engine/notation';
import { applyUciMove, computeBoardPhysics, moveToUci } from '../../engine/physics';
import { sfx } from '../../engine/soundHaptics';
import { stockfish } from '../../engine/stockfish';
import { useSwipe } from '../../hooks/useGestures';
import type { Color, CorpusItem, SkillProfileRecord } from '../../types';

interface VizDrillProps {
  pool: CorpusItem[];
  profile: SkillProfileRecord;
  onRefreshData: () => Promise<void>;
}

interface VizChallenge {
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
  finalFen: string;
}

const EMPTY_SHAPES: DrawShape[] = [];
const EMPTY_SQUARES: string[] = [];

const PIECE_NAMES: Record<string, string> = {
  p: 'Pawn',
  n: 'Knight',
  b: 'Bishop',
  r: 'Rook',
  q: 'Queen',
  k: 'King',
};

async function buildVizChallenge(
  pool: CorpusItem[],
  targetPlyDepth: number,
  seenIds: Set<string>,
  roundIdx: number
): Promise<VizChallenge> {
  const candidates = pool.filter((c) => c.pvUci.length >= 3);
  const basePool = candidates.length > 0 ? candidates : pool;
  const unseen = basePool.filter((c) => !seenIds.has(c.id));
  const activePool = unseen.length > 0 ? unseen : basePool;
  if (unseen.length === 0) seenIds.clear();

  const chosen = activePool[Math.floor(Math.random() * activePool.length)];
  seenIds.add(chosen.id);

  const chess = new Chess(chosen.fen);
  const orientation = chess.turn() as Color;
  const beforePhys = computeBoardPhysics(chosen.fen, orientation);
  const beforeUndef = new Set([
    ...beforePhys.enemyUndefendedSquares,
    ...beforePhys.undefendedSquares,
  ]);

  const sim = new Chess(chosen.fen);
  const moveLabels: VizChallenge['moveLabels'] = [];
  const pvUci: string[] = [];

  // Track exact location of pieces that actually moved so prompts test real calculation
  const trackedByCurrentSq = new Map<
    Square,
    { originSq: Square; type: 'p' | 'n' | 'b' | 'r' | 'q' | 'k'; color: Color }
  >();
  let lastMovedTo: Square | null = null;
  let lastMovedColor: Color = orientation;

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

    const existing = trackedByCurrentSq.get(mv.from);
    trackedByCurrentSq.delete(mv.from);
    trackedByCurrentSq.delete(mv.to);
    trackedByCurrentSq.set(mv.to, {
      originSq: existing ? existing.originSq : mv.from,
      type: mv.promotion ?? mv.piece,
      color: mv.color,
    });

    moveLabels.push({
      prefix: mv.color === 'w' ? `${moveNum}.` : i === 0 ? `${moveNum}...` : '',
      san: mv.san,
      move: mv,
      inCheck: sim.inCheck(),
      isCheckmate: sim.isCheckmate(),
    });
    pvUci.push(moveToUci(mv));
    lastMovedTo = mv.to;
    lastMovedColor = mv.color;
  }

  const phys = computeBoardPhysics(sim.fen(), orientation);
  const allUndefended = Array.from(
    new Set([...phys.enemyUndefendedSquares, ...phys.undefendedSquares])
  );
  const newlyUndefended = allUndefended.filter((sq) => !beforeUndef.has(sq));

  const movedSurvivors = Array.from(trackedByCurrentSq.entries()).filter(
    ([, info]) => info.type !== 'k'
  );
  const trackedPick =
    movedSurvivors.length > 0
      ? movedSurvivors[roundIdx % movedSurvivors.length]
      : null;

  const preferNewlyUndefended = roundIdx % 2 === 1;
  if (preferNewlyUndefended && newlyUndefended.length > 0) {
    return {
      startFen: chosen.fen,
      orientation,
      moveLabels,
      pvUci,
      targetSquares: newlyUndefended,
      prompt: 'Tap a piece left newly undefended after these moves',
      finalFen: sim.fen(),
    };
  }

  if (trackedPick) {
    const [finalSq, info] = trackedPick;
    const colorLabel = info.color === 'w' ? 'White' : 'Black';
    const pieceLabel = PIECE_NAMES[info.type] ?? 'Piece';
    return {
      startFen: chosen.fen,
      orientation,
      moveLabels,
      pvUci,
      targetSquares: [finalSq],
      prompt: `Where does the ${colorLabel} ${pieceLabel} from ${info.originSq} end up?`,
      finalFen: sim.fen(),
    };
  }

  if (newlyUndefended.length > 0) {
    return {
      startFen: chosen.fen,
      orientation,
      moveLabels,
      pvUci,
      targetSquares: newlyUndefended,
      prompt: 'Tap a piece left newly undefended after these moves',
      finalFen: sim.fen(),
    };
  }

  if (lastMovedTo) {
    const lastLabel = lastMovedColor === 'w' ? 'White' : 'Black';
    return {
      startFen: chosen.fen,
      orientation,
      moveLabels,
      pvUci,
      targetSquares: [lastMovedTo],
      prompt: `Which square does ${lastLabel} land on with the final move?`,
      finalFen: sim.fen(),
    };
  }

  const oppKing = sim.findPiece({ type: 'k', color: orientation === 'w' ? 'b' : 'w' });
  return {
    startFen: chosen.fen,
    orientation,
    moveLabels,
    pvUci,
    targetSquares: oppKing,
    prompt: 'Where is their King after these moves?',
    finalFen: sim.fen(),
  };
}

export const VizDrill: React.FC<VizDrillProps> = ({ pool, profile, onRefreshData }) => {
  const notationStyle = useNotationStyle();
  const [viz, setViz] = useState<VizChallenge | null>(null);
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

  const loadNextViz = async (depth: number) => {
    loadedDepthRef.current = depth;
    setVizLoading(true);
    setVizRevealed(false);
    setVizReplayFen(null);
    setVizLastMove(undefined);
    setVizReplayShapes(EMPTY_SHAPES);
    setVizStatus(null);
    setWrongSquare(null);
    try {
      const next = await buildVizChallenge(pool, depth, seenIdsRef.current, roundRef.current++);
      setViz(next);
    } finally {
      setVizLoading(false);
    }
  };

  useEffect(() => {
    if (!viz && !vizLoading && pool.length > 0) {
      loadNextViz(profile.calibration.vizPlyDepth);
    }
  }, [pool.length]);

  useEffect(() => {
    if (
      viz &&
      !vizRevealed &&
      !vizLoading &&
      pool.length > 0 &&
      loadedDepthRef.current !== profile.calibration.vizPlyDepth
    ) {
      loadNextViz(profile.calibration.vizPlyDepth);
    }
  }, [profile.calibration.vizPlyDepth]);

  const handleVizSquareClick = async (sq: string) => {
    if (!viz || vizRevealed) return;
    setVizRevealed(true);
    const hit = viz.targetSquares.includes(sq as Square);
    if (hit) {
      sfx.play('solve');
      setWrongSquare(null);
      const nextStreak = vizStreak + 1;
      setVizStreak(nextStreak);
      setVizStatus(`Exact · ${sq}`);
      if (nextStreak >= 2 && profile.calibration.vizPlyDepth < 8) {
        const bumped = profile.calibration.vizPlyDepth + 1;
        loadedDepthRef.current = bumped;
        await updateCalibration({ vizPlyDepth: bumped });
        setVizStreak(0);
      }
      await updateSkillDna('plyDepth', 20, true);
    } else {
      sfx.play('wrong');
      setWrongSquare(sq);
      setVizStreak(0);
      setVizStatus(`Missed · tapped ${sq}, right square was ${viz.targetSquares.join(', ')}`);
      if (profile.calibration.vizPlyDepth > 3) {
        const lowered = profile.calibration.vizPlyDepth - 1;
        loadedDepthRef.current = lowered;
        await updateCalibration({ vizPlyDepth: lowered });
      }
      await updateSkillDna('plyDepth', -10, false, 'Horizon Cut-off');
    }
    await onRefreshData();
  };

  const vizSwipe = useSwipe({
    onSwipeLeft: () => loadNextViz(profile.calibration.vizPlyDepth),
    disabled: vizLoading,
  });

  if (!viz) {
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-2 w-2 rounded-full bg-[#c8a15a] animate-ping" />
      </div>
    );
  }

  const showTargetHighlights = vizRevealed && (!vizReplayFen || vizReplayFen === viz.finalFen);
  const boardShapes = vizRevealed
    ? [
        ...vizReplayShapes,
        ...(showTargetHighlights && wrongSquare
          ? [{ orig: wrongSquare as Key, brush: 'red' as const }]
          : []),
      ]
    : EMPTY_SHAPES;

  return (
    <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
      <div className="flex flex-col items-center">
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
        className="salon-card swipe-surface flex flex-col justify-between gap-5 rounded-sm p-5 transition-transform duration-75"
        style={{
          transform: vizSwipe.dragX < 0 ? `translateX(${vizSwipe.dragX * 0.25}px)` : undefined,
        }}
      >
        <div className="space-y-4">
          <div className="flex items-baseline justify-between border-b border-[#c8a15a]/12 pb-3">
            <span className="font-serif text-lg font-medium text-[#f4ead8]">{viz.prompt}</span>
            <span className="font-mono text-xs text-[#8a7a67]">{vizStreak}/2</span>
          </div>

          {!vizRevealed ? (
            <div className="flex flex-wrap gap-2">
              {viz.moveLabels.map((m, idx) => (
                <span
                  key={idx}
                  className="salon-inset whitespace-nowrap rounded-sm px-3 py-1.5 font-mono text-sm font-medium text-[#f4ead8]"
                >
                  {m.prefix && <span className="mr-1.5 text-[#8a7a67]">{m.prefix}</span>}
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
              label="Step through the moves live"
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
              className={`rounded-sm border px-3.5 py-2.5 text-xs font-medium ${
                vizStatus.startsWith('Exact')
                  ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                  : 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]'
              }`}
            >
              {vizStatus}
            </div>
          )}
        </div>

        <SwipeNextPill
          label={vizLoading ? 'Generating...' : undefined}
          disabled={vizLoading}
          onNext={() => loadNextViz(profile.calibration.vizPlyDepth)}
        />
      </div>
    </div>
  );
};
