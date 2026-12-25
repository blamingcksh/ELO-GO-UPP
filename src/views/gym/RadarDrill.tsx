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
import { computeBoardPhysics, moveToUci, withFlippedTurn } from '../../engine/physics';
import { selectSpotLooseCandidate } from '../../engine/radarFilter';
import { playChessMoveSound, sfx } from '../../engine/soundHaptics';
import { scoreCpForColor, stockfish, winProbForColor } from '../../engine/stockfish';
import { resolveGymCandidatePool, type GymPoolSource } from '../../engine/userGymPool';
import { useSwipe } from '../../hooks/useGestures';
import type { Color, CorpusItem, SkillProfileRecord } from '../../types';

interface RadarDrillProps {
  libraryPool: CorpusItem[];
  userPool: CorpusItem[];
  poolSource: GymPoolSource;
  profile: SkillProfileRecord;
  onRefreshData: () => Promise<void>;
}

interface RadarChallenge {
  kind: 'HANGING_SCAN' | 'NULL_MOVE_THREAT';
  fen: string;
  orientation: Color;
  targetSquares: string[];
  killerUci?: string;
  killerPv?: string[];
  killerWinProbOpp?: number;
  killerScoreCpOpp?: number;
  killerIsMate?: boolean;
  prompt: string;
  sourceMeta?: CorpusItem['gameMeta'];
}

const EMPTY_SHAPES: DrawShape[] = [];
const EMPTY_SQUARES: string[] = [];

function shuffleArray<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function countNonKingPieces(fen: string, color: Color): number {
  const chess = new Chess(fen);
  let count = 0;
  for (const row of chess.board()) {
    for (const sq of row) {
      if (sq && sq.color === color && sq.type !== 'k') count++;
    }
  }
  return count;
}

async function buildRadarChallenge(
  libraryPool: CorpusItem[],
  userPool: CorpusItem[],
  poolSource: GymPoolSource,
  roundIdx: number,
  seenIds: Set<string>,
  profile?: SkillProfileRecord
): Promise<RadarChallenge | null> {
  const tunnelVision = profile?.failureHistogram['Tunnel Vision'] ?? 0;
  const nullMoveProb = tunnelVision >= 3 ? 0.65 : (profile?.dna.prophylaxis ?? 1000) < 1000 ? 0.6 : 0.45;
  const preferNullMove = Math.random() < nullMoveProb;
  if (preferNullMove) {
    const rawCandidates = resolveGymCandidatePool({
      libraryPool,
      userPool,
      source: poolSource,
      roundIdx,
      filter: (c) => {
        if (c.pvUci.length < 2) return false;
        const flipped = withFlippedTurn(c.fen);
        if (!flipped) return false;
        const oppColor = new Chess(flipped).turn() as Color;
        return countNonKingPieces(flipped, oppColor) >= 2;
      },
    });
    const unseen = rawCandidates.filter((c) => !seenIds.has(c.id));
    const candidates = shuffleArray(unseen.length > 0 ? unseen : rawCandidates);

    for (const pick of candidates.slice(0, 8)) {
      const flipped = withFlippedTurn(pick.fen);
      if (!flipped) continue;
      const res = await stockfish.analyze(flipped, { depth: 13, multiPv: 1, movetime: 1200 });
      if (res.bestMove && res.lines[0]) {
        const oppColor = new Chess(flipped).turn() as Color;
        const userColor = oppColor === 'w' ? 'b' : 'w';
        const killerWinProbOpp = winProbForColor(res.lines[0], oppColor, oppColor);
        const killerScoreCpOpp = scoreCpForColor(res.lines[0], oppColor, oppColor);
        const killerIsMate = res.lines[0].mate !== null && res.lines[0].mate > 0;
        if (!killerIsMate && killerWinProbOpp < 60) continue;
        seenIds.add(pick.id);
        return {
          kind: 'NULL_MOVE_THREAT',
          fen: pick.fen,
          orientation: userColor,
          targetSquares: [res.bestMove.slice(2, 4)],
          killerUci: res.bestMove,
          killerPv: res.lines[0].pv.length > 0 ? res.lines[0].pv.slice(0, 5) : [res.bestMove],
          killerWinProbOpp,
          killerScoreCpOpp,
          killerIsMate,
          prompt: `If you skip your turn, play ${oppColor === 'w' ? 'White' : 'Black'}'s strongest threat`,
          sourceMeta: pick.gameMeta,
        };
      }
    }
  }

  // Find rich, active non-pawn undefended piece positions (filtering out corner-rook openings & sparse endgames)
  const activePool = resolveGymCandidatePool({
    libraryPool,
    userPool,
    source: poolSource,
    roundIdx,
  });
  const strictActiveOnly = poolSource === 'my_games';
  const selected = selectSpotLooseCandidate({
    activePool,
    libraryPool,
    seenIds,
    strictActiveOnly,
  });

  if (!selected && strictActiveOnly) {
    return null;
  }

  const pick = selected?.item ?? activePool[0] ?? libraryPool[0];
  if (!pick) return null;
  seenIds.add(pick.id);
  const turn = new Chess(pick.fen).turn() as Color;
  const finalTargets =
    selected?.targets ??
    (() => {
      const c = new Chess(pick.fen);
      const t = c.turn() as Color;
      const phys = computeBoardPhysics(pick.fen, t);
      return Array.from(new Set([...phys.enemyUndefendedSquares, ...phys.undefendedSquares])).filter(
        (sq) => {
          const piece = c.get(sq as Square);
          return Boolean(piece && piece.type !== 'p' && piece.type !== 'k');
        }
      );
    })();

  return {
    kind: 'HANGING_SCAN',
    fen: pick.fen,
    orientation: turn,
    targetSquares: finalTargets,
    prompt:
      finalTargets.length === 1
        ? 'Tap the unprotected piece (not a pawn)'
        : `Tap all ${finalTargets.length} unprotected pieces (not pawns)`,
    sourceMeta: pick.gameMeta,
  };
}

type RadarOutcome =
  | null
  | { kind: 'clear'; elapsed: string }
  | { kind: 'miss_sq'; targets: string[] }
  | { kind: 'timeout_sq'; targets: string[] }
  | { kind: 'spotted'; move: Move; inCheck: boolean; isCheckmate: boolean }
  | { kind: 'missed_threat'; flippedFen: string; killerUci: string }
  | { kind: 'timeout_threat'; flippedFen: string; killerUci: string }
  | { kind: 'engine_error'; message: string };

export const RadarDrill: React.FC<RadarDrillProps> = ({
  libraryPool,
  userPool,
  poolSource,
  profile,
  onRefreshData,
}) => {
  const notationStyle = useNotationStyle();
  const [radar, setRadar] = useState<RadarChallenge | null>(null);
  const [loading, setLoading] = useState(false);
  const [radarBoardFen, setRadarBoardFen] = useState<string>(new Chess().fen());
  const [radarLastMove, setRadarLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [radarShapes, setRadarShapes] = useState<DrawShape[]>(EMPTY_SHAPES);
  const [radarClicks, setRadarClicks] = useState<string[]>(EMPTY_SQUARES);
  const [radarTimeLeft, setRadarTimeLeft] = useState(profile.calibration.radarSeconds);
  const [radarDone, setRadarDone] = useState(false);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const [snapVersion, setSnapVersion] = useState(0);
  const [radarOutcome, setRadarOutcome] = useState<RadarOutcome>(null);
  const [radarRound, setRadarRound] = useState(0);

  const finishedRef = useRef(false);
  const missStreakRef = useRef(0);
  const solveStreakRef = useRef(0);
  const lastTickSecRef = useRef<number | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const loadedSourceRef = useRef<GymPoolSource>(poolSource);
  const activeRunIdRef = useRef(0);
  const judgeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      activeRunIdRef.current++;
      judgeAbortRef.current?.abort();
    };
  }, []);

  const loadNextRadar = async (
    nextRound: number,
    sourceOverride: GymPoolSource = poolSource
  ) => {
    activeRunIdRef.current++;
    judgeAbortRef.current?.abort();
    judgeAbortRef.current = null;
    loadedSourceRef.current = sourceOverride;
    setLoading(true);
    finishedRef.current = false;
    lastTickSecRef.current = null;
    setCheckingEngine(false);
    setRadarDone(false);
    setRadarClicks(EMPTY_SQUARES);
    setRadarOutcome(null);
    setRadarLastMove(undefined);
    setRadarShapes(EMPTY_SHAPES);
    setRadarTimeLeft(profile.calibration.radarSeconds);
    try {
      const ch = await buildRadarChallenge(
        libraryPool,
        userPool,
        sourceOverride,
        nextRound,
        seenIdsRef.current,
        profile
      );
      setRadar(ch);
      if (ch) {
        setRadarBoardFen(
          ch.kind === 'NULL_MOVE_THREAT' ? (withFlippedTurn(ch.fen) ?? ch.fen) : ch.fen
        );
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!radar && !loading && (libraryPool.length > 0 || userPool.length > 0)) {
      loadNextRadar(0, poolSource);
    }
  }, [libraryPool.length, userPool.length]);

  useEffect(() => {
    if (loadedSourceRef.current === poolSource) return;
    seenIdsRef.current.clear();
    setRadarRound(0);
    loadNextRadar(0, poolSource);
  }, [poolSource]);

  // Pure countdown updater — paused while checking engine
  useEffect(() => {
    if (!radar || radarDone || loading || checkingEngine) return;
    const id = window.setInterval(() => {
      setRadarTimeLeft((t) => {
        if (t <= 0.2) return 0;
        return Math.max(0, Math.round((t - 0.2) * 10) / 10);
      });
    }, 200);
    return () => window.clearInterval(id);
  }, [radar, radarDone, loading, checkingEngine]);

  // Tick audio + timeout handling outside state updaters (StrictMode safe)
  useEffect(() => {
    if (!radar || radarDone || loading || checkingEngine) return;

    if (radarTimeLeft > 0 && radarTimeLeft <= 2.0) {
      const whole = Math.round(radarTimeLeft);
      if (Math.abs(radarTimeLeft - whole) < 0.05 && lastTickSecRef.current !== whole) {
        lastTickSecRef.current = whole;
        sfx.play('tick');
      }
    }

    if (radarTimeLeft === 0 && !finishedRef.current) {
      finishedRef.current = true;
      setRadarDone(true);
      sfx.play('wrong');

      if (radar.kind === 'NULL_MOVE_THREAT' && radar.killerUci) {
        const flipped = withFlippedTurn(radar.fen) ?? radar.fen;
        setRadarOutcome({ kind: 'timeout_threat', flippedFen: flipped, killerUci: radar.killerUci });
        setRadarShapes([
          {
            orig: radar.killerUci.slice(0, 2) as Key,
            dest: radar.killerUci.slice(2, 4) as Key,
            brush: 'green',
          },
        ]);
      } else {
        setRadarOutcome({ kind: 'timeout_sq', targets: radar.targetSquares });
      }

      (async () => {
        solveStreakRef.current = 0;
        missStreakRef.current += 1;
        if (missStreakRef.current >= 2) {
          missStreakRef.current = 0;
          const nextSec = Math.min(12, Math.round((profile.calibration.radarSeconds + 0.5) * 10) / 10);
          await updateCalibration({ radarSeconds: nextSec });
        }
        const dnaKey = radar.kind === 'NULL_MOVE_THREAT' ? 'prophylaxis' : 'blunderRadar';
        await recordPillarEvidence('boardVision', {
          solved: false,
          quality: 'fail',
          failureMode: 'Tunnel Vision',
          source: 'drill',
          legacyDnaKey: dnaKey,
          legacyDelta: -10,
        });
        await onRefreshData();
      })();
    }
  }, [radarTimeLeft, radar, radarDone, loading, checkingEngine]);

  const handleRadarSquareClick = async (sq: string) => {
    if (!radar || radarDone || finishedRef.current || radar.kind !== 'HANGING_SCAN') return;
    if (radarClicks.includes(sq)) return;

    if (!radar.targetSquares.includes(sq)) {
      finishedRef.current = true;
      sfx.play('wrong');
      setRadarDone(true);
      setRadarOutcome({ kind: 'miss_sq', targets: radar.targetSquares });
      solveStreakRef.current = 0;
      missStreakRef.current += 1;
      if (missStreakRef.current >= 2) {
        missStreakRef.current = 0;
        const nextSec = Math.min(12, Math.round((profile.calibration.radarSeconds + 0.5) * 10) / 10);
        await updateCalibration({ radarSeconds: nextSec });
      }
      await recordPillarEvidence('boardVision', {
        solved: false,
        quality: 'fail',
        failureMode: 'Tunnel Vision',
        source: 'drill',
        legacyDnaKey: 'blunderRadar',
        legacyDelta: -10,
      });
      await onRefreshData();
      return;
    }

    const next = [...radarClicks, sq];
    setRadarClicks(next);
    if (next.length >= radar.targetSquares.length) {
      finishedRef.current = true;
      sfx.play('solve');
      setRadarDone(true);
      missStreakRef.current = 0;
      solveStreakRef.current += 1;
      setRadarOutcome({
        kind: 'clear',
        elapsed: (profile.calibration.radarSeconds - radarTimeLeft).toFixed(1),
      });
      if (solveStreakRef.current >= 2) {
        solveStreakRef.current = 0;
        const nextSec = Math.max(2.5, Math.round((profile.calibration.radarSeconds - 0.5) * 10) / 10);
        await updateCalibration({ radarSeconds: nextSec });
      }
      await recordPillarEvidence('boardVision', {
        solved: true,
        quality: 'good',
        source: 'drill',
        legacyDnaKey: 'blunderRadar',
        legacyDelta: 18,
      });
      await onRefreshData();
    } else {
      sfx.play('toggle');
    }
  };

  const handleRadarNullMove = async (from: string, to: string, promotion?: string) => {
    if (!radar || radarDone || finishedRef.current || checkingEngine || radar.kind !== 'NULL_MOVE_THREAT') {
      setSnapVersion((v) => v + 1);
      return;
    }
    const flipped = withFlippedTurn(radar.fen);
    if (!flipped) return;
    const chess = new Chess(flipped);
    const oppColor = chess.turn() as Color;
    let mv = null;
    try {
      mv = chess.move(promotion ? { from, to, promotion } : { from, to });
    } catch {
      mv = null;
    }
    if (!mv) {
      setSnapVersion((v) => v + 1);
      return;
    }
    const uci = moveToUci(mv);
    const runId = ++activeRunIdRef.current;
    judgeAbortRef.current?.abort();
    const controller = new AbortController();
    judgeAbortRef.current = controller;
    setCheckingEngine(true);

    try {
      let accepted = uci === radar.killerUci;
      if (!accepted && radar.killerWinProbOpp !== undefined) {
        if (radar.killerIsMate) {
          if (chess.isCheckmate()) {
            accepted = true;
          } else {
            const afterEval = await stockfish.analyze(chess.fen(), {
              depth: 13,
              multiPv: 1,
              movetime: 1200,
              signal: controller.signal,
            });
            if (runId !== activeRunIdRef.current) return;
            const line = afterEval.lines[0];
            if (!line) {
              setSnapVersion((v) => v + 1);
              setRadarOutcome({ kind: 'engine_error', message: 'Engine busy — try again' });
              return;
            }
            if (line.mate !== null && line.mate < 0) {
              accepted = true;
            }
          }
        } else {
          const afterEval = await stockfish.analyze(chess.fen(), {
            depth: 13,
            multiPv: 1,
            movetime: 1200,
            signal: controller.signal,
          });
          if (runId !== activeRunIdRef.current) return;
          if (!afterEval.lines[0]) {
            setSnapVersion((v) => v + 1);
            setRadarOutcome({ kind: 'engine_error', message: 'Engine busy — try again' });
            return;
          }
          const nextTurn = chess.turn() as Color;
          const winAfterOpp = winProbForColor(afterEval.lines[0], nextTurn, oppColor);
          const scoreAfterOpp = scoreCpForColor(afterEval.lines[0], nextTurn, oppColor);
          const cpGap = (radar.killerScoreCpOpp ?? scoreAfterOpp) - scoreAfterOpp;
          if (winAfterOpp >= radar.killerWinProbOpp - 4 && cpGap <= 120) {
            accepted = true;
          }
        }
      }

      if (runId !== activeRunIdRef.current) return;
      finishedRef.current = true;
      setRadarDone(true);
      if (accepted) {
        missStreakRef.current = 0;
        solveStreakRef.current += 1;
        playChessMoveSound(mv, chess.inCheck());
        setRadarBoardFen(chess.fen());
        setRadarLastMove([from as Key, to as Key]);
        setRadarShapes(EMPTY_SHAPES);
        window.setTimeout(() => sfx.play('solve'), 120);
        setRadarOutcome({
          kind: 'spotted',
          move: mv,
          inCheck: chess.inCheck(),
          isCheckmate: chess.isCheckmate(),
        });
        if (solveStreakRef.current >= 2) {
          solveStreakRef.current = 0;
          const nextSec = Math.max(2.5, Math.round((profile.calibration.radarSeconds - 0.5) * 10) / 10);
          await updateCalibration({ radarSeconds: nextSec });
        }
        await recordPillarEvidence('boardVision', {
          solved: true,
          quality: 'perfect',
          source: 'drill',
          legacyDnaKey: 'prophylaxis',
          legacyDelta: 20,
        });
      } else {
        solveStreakRef.current = 0;
        missStreakRef.current += 1;
        setSnapVersion((v) => v + 1);
        sfx.play('wrong');
        if (radar.killerUci) {
          setRadarShapes([
            {
              orig: radar.killerUci.slice(0, 2) as Key,
              dest: radar.killerUci.slice(2, 4) as Key,
              brush: 'green',
            },
          ]);
        }
        if (missStreakRef.current >= 2) {
          missStreakRef.current = 0;
          const nextSec = Math.min(12, Math.round((profile.calibration.radarSeconds + 0.5) * 10) / 10);
          await updateCalibration({ radarSeconds: nextSec });
        }
        setRadarOutcome({
          kind: 'missed_threat',
          flippedFen: flipped,
          killerUci: radar.killerUci ?? '',
        });
        await recordPillarEvidence('boardVision', {
          solved: false,
          quality: 'fail',
          failureMode: 'Tunnel Vision',
          source: 'drill',
          legacyDnaKey: 'prophylaxis',
          legacyDelta: -10,
        });
      }
      await onRefreshData();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (runId === activeRunIdRef.current) {
        setSnapVersion((v) => v + 1);
        setRadarOutcome({ kind: 'engine_error', message: 'Engine busy — try again' });
      }
    } finally {
      if (runId === activeRunIdRef.current) {
        setCheckingEngine(false);
        judgeAbortRef.current = null;
      }
    }
  };

  const radarSwipe = useSwipe({
    onSwipeLeft: () => {
      if (loading) return;
      const nextR = radarRound + 1;
      setRadarRound(nextR);
      loadNextRadar(nextR);
    },
    disabled: loading,
  });

  if (!radar) {
    if (!loading && poolSource === 'my_games') {
      return (
        <div className="kyoto-surface mx-auto max-w-md p-6 text-center text-xs text-[#a8b5ac]">
          No loose-piece boards left in your games — switch to Mix or sync more games.
        </div>
      );
    }
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-2.5 w-2.5 rounded-full bg-[#7fb069] animate-ping" />
      </div>
    );
  }

  const radarStatus = !radarOutcome
    ? null
    : radarOutcome.kind === 'clear'
      ? `Clear · ${radarOutcome.elapsed}s`
      : radarOutcome.kind === 'miss_sq'
        ? `Miss · ${radarOutcome.targets.join(', ')}`
        : radarOutcome.kind === 'timeout_sq'
          ? `Out of time · ${radarOutcome.targets.join(', ')}`
          : radarOutcome.kind === 'spotted'
            ? `Spotted · ${formatMove(radarOutcome.move, { style: notationStyle, inCheck: radarOutcome.inCheck, isCheckmate: radarOutcome.isCheckmate })}`
            : radarOutcome.kind === 'missed_threat'
              ? `Missed · Best threat was ${formatUciMove(radarOutcome.flippedFen, radarOutcome.killerUci, notationStyle)}`
              : radarOutcome.kind === 'engine_error'
                ? radarOutcome.message
                : `Out of time · Best threat was ${formatUciMove(radarOutcome.flippedFen, radarOutcome.killerUci, notationStyle)}`;

  const radarIsSuccess =
    radarOutcome?.kind === 'clear' || radarOutcome?.kind === 'spotted';

  const highlightedSquares =
    radar.kind === 'HANGING_SCAN'
      ? radarDone
        ? radar.targetSquares
        : radarClicks
      : EMPTY_SQUARES;

  return (
    <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
      <div className="flex w-full flex-col items-center">
        <ChessBoard
          fen={radarBoardFen}
          orientation={radar.orientation}
          mode={
            radarDone || checkingEngine
              ? 'viewOnly'
              : radar.kind === 'HANGING_SCAN'
                ? 'selectSquare'
                : 'play'
          }
          lastMove={radarLastMove}
          shapes={radarShapes}
          highlightedSquares={highlightedSquares}
          onSquareClick={handleRadarSquareClick}
          onMove={handleRadarNullMove}
          boardSyncKey={snapVersion}
          sizeClass="w-full max-w-[540px]"
        />
      </div>

      <div
        {...radarSwipe.bind}
        className="kyoto-surface swipe-surface flex min-w-0 flex-col justify-between gap-5 p-5 transition-transform duration-75"
        style={{
          transform: radarSwipe.dragX < 0 ? `translateX(${radarSwipe.dragX * 0.25}px)` : undefined,
        }}
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-base font-semibold text-[#e8ece6]">
              {radar.prompt.replace(/\s*\(not pawns\)/i, '')}
            </span>
            <span className="shrink-0 rounded-full bg-[#d96b52]/20 px-3 py-1 font-mono text-xs font-semibold text-[#f08c75]">
              {radarTimeLeft.toFixed(1)}s
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {radar.kind === 'HANGING_SCAN' && (
              <>
                <div className="flex items-center gap-1.5">
                  {radar.targetSquares.map((sq, i) => (
                    <span
                      key={sq}
                      className={`h-2.5 w-2.5 rounded-full transition ${
                        i < radarClicks.length ? 'bg-[#7fb069]' : 'bg-[#2a3730]'
                      }`}
                    />
                  ))}
                </div>
                <span className="font-mono text-xs text-[#a8b5ac]">
                  {radarClicks.length}/{radar.targetSquares.length}
                </span>
                <span className="rounded-full bg-[#212c26] px-2.5 py-0.5 text-[11px] font-medium text-[#c5d1c9]">
                  No pawns
                </span>
              </>
            )}
            {radar.sourceMeta && (
              <span
                title={`From your game vs ${radar.sourceMeta.opponent}`}
                className="rounded-full bg-[#212c26] px-2.5 py-0.5 text-[11px] font-medium text-[#d4b483]"
              >
                M{radar.sourceMeta.moveNumber}
              </span>
            )}
          </div>

          {checkingEngine && (
            <div className="flex items-center gap-2 text-xs text-[#d4b483]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#d4b483] animate-ping" />
              Checking...
            </div>
          )}

          {radarStatus && (
            <div
              className={`rounded-xl px-3.5 py-2.5 text-xs font-medium ${
                radarIsSuccess
                  ? 'bg-[#7fb069]/18 text-[#9ad082]'
                  : 'bg-[#d96b52]/18 text-[#f08c75]'
              }`}
            >
              {radarStatus}
            </div>
          )}

          {radarDone && radar.kind === 'NULL_MOVE_THREAT' && radar.killerPv && radar.killerPv.length > 0 && (
            <InteractiveLinePlayer
              baseFen={withFlippedTurn(radar.fen) ?? radar.fen}
              pvUci={radar.killerPv}
              initialStep={radarIsSuccess ? 1 : 0}
              label="Strongest threat"
              tone={radarIsSuccess ? 'good' : 'danger'}
              onStepChange={(step) => {
                setRadarBoardFen(step.fen);
                setRadarLastMove(step.lastMove);
                setRadarShapes(step.nextArrow ? [step.nextArrow] : EMPTY_SHAPES);
              }}
            />
          )}
        </div>

        <SwipeNextPill
          label={loading ? 'Loading...' : undefined}
          disabled={loading}
          onNext={() => {
            const nextR = radarRound + 1;
            setRadarRound(nextR);
            loadNextRadar(nextR);
          }}
        />
      </div>
    </div>
  );
};
