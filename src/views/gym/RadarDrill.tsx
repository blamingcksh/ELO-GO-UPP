import React, { useEffect, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../../components/ChessBoard';
import { SwipeNextPill } from '../../components/GestureControls';
import { updateCalibration, updateSkillDna } from '../../db/database';
import { computeBoardPhysics, moveToUci, uciToSan, withFlippedTurn } from '../../engine/physics';
import { playChessMoveSound, sfx } from '../../engine/soundHaptics';
import { scoreCpForColor, stockfish, winProbForColor } from '../../engine/stockfish';
import { useSwipe } from '../../hooks/useGestures';
import type { Color, CorpusItem, SkillProfileRecord } from '../../types';

interface RadarDrillProps {
  pool: CorpusItem[];
  profile: SkillProfileRecord;
  onRefreshData: () => Promise<void>;
}

interface RadarChallenge {
  kind: 'HANGING_SCAN' | 'NULL_MOVE_THREAT';
  fen: string;
  orientation: Color;
  targetSquares: string[];
  killerUci?: string;
  killerWinProbOpp?: number;
  killerScoreCpOpp?: number;
  killerIsMate?: boolean;
  prompt: string;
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
  pool: CorpusItem[],
  preferNullMove: boolean,
  seenIds: Set<string>
): Promise<RadarChallenge> {
  if (preferNullMove) {
    const rawCandidates = pool.filter((c) => {
      if (c.pvUci.length < 2) return false;
      const flipped = withFlippedTurn(c.fen);
      if (!flipped) return false;
      const oppColor = new Chess(flipped).turn() as Color;
      return countNonKingPieces(flipped, oppColor) >= 2;
    });
    const unseen = rawCandidates.filter((c) => !seenIds.has(c.id));
    const candidates = shuffleArray(unseen.length > 0 ? unseen : rawCandidates);

    for (const pick of candidates.slice(0, 8)) {
      const flipped = withFlippedTurn(pick.fen);
      if (!flipped) continue;
      const res = await stockfish.analyze(flipped, { depth: 9, multiPv: 1, movetime: 90 });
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
          killerWinProbOpp,
          killerScoreCpOpp,
          killerIsMate,
          prompt: `If you skip your turn, play ${oppColor === 'w' ? 'White' : 'Black'}'s strongest threat`,
        };
      }
    }
  }

  // Sample up to 60 items from the pool to find clean hanging-piece positions quickly
  const sampleSlice = shuffleArray(pool).slice(0, 60);
  const withUndefended = sampleSlice.filter((c) => {
    if (seenIds.has(c.id)) return false;
    const t = new Chess(c.fen).turn() as Color;
    const phys = computeBoardPhysics(c.fen, t);
    const targets = new Set([...phys.enemyUndefendedSquares, ...phys.undefendedSquares]);
    return targets.size >= 1 && targets.size <= 4;
  });
  const pick = withUndefended[0] ?? sampleSlice[0] ?? pool[0];
  seenIds.add(pick.id);

  const turn = new Chess(pick.fen).turn() as Color;
  const phys = computeBoardPhysics(pick.fen, turn);
  const targets = Array.from(new Set([...phys.enemyUndefendedSquares, ...phys.undefendedSquares]));
  const finalTargets = targets.length > 0 ? targets : [pick.pvUci[0].slice(2, 4)];

  return {
    kind: 'HANGING_SCAN',
    fen: pick.fen,
    orientation: turn,
    targetSquares: finalTargets,
    prompt:
      finalTargets.length === 1
        ? 'Tap the undefended piece'
        : `Tap all ${finalTargets.length} undefended pieces`,
  };
}

export const RadarDrill: React.FC<RadarDrillProps> = ({ pool, profile, onRefreshData }) => {
  const [radar, setRadar] = useState<RadarChallenge | null>(null);
  const [loading, setLoading] = useState(false);
  const [radarBoardFen, setRadarBoardFen] = useState<string>(new Chess().fen());
  const [radarLastMove, setRadarLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [radarShapes, setRadarShapes] = useState<DrawShape[]>(EMPTY_SHAPES);
  const [radarClicks, setRadarClicks] = useState<string[]>(EMPTY_SQUARES);
  const [radarTimeLeft, setRadarTimeLeft] = useState(profile.calibration.radarSeconds);
  const [radarDone, setRadarDone] = useState(false);
  const [radarStatus, setRadarStatus] = useState<string | null>(null);
  const [radarRound, setRadarRound] = useState(0);

  const finishedRef = useRef(false);
  const missStreakRef = useRef(0);
  const lastTickSecRef = useRef<number | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());

  const loadNextRadar = async (nextRound: number) => {
    setLoading(true);
    finishedRef.current = false;
    lastTickSecRef.current = null;
    setRadarDone(false);
    setRadarClicks(EMPTY_SQUARES);
    setRadarStatus(null);
    setRadarLastMove(undefined);
    setRadarShapes(EMPTY_SHAPES);
    setRadarTimeLeft(profile.calibration.radarSeconds);
    try {
      const ch = await buildRadarChallenge(pool, nextRound % 2 === 1, seenIdsRef.current);
      setRadar(ch);
      setRadarBoardFen(
        ch.kind === 'NULL_MOVE_THREAT' ? (withFlippedTurn(ch.fen) ?? ch.fen) : ch.fen
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!radar && !loading && pool.length > 0) {
      loadNextRadar(0);
    }
  }, [pool.length]);

  // Pure countdown updater — zero side effects inside setState
  useEffect(() => {
    if (!radar || radarDone || loading) return;
    const id = window.setInterval(() => {
      setRadarTimeLeft((t) => {
        if (t <= 0.2) return 0;
        return Math.max(0, Math.round((t - 0.2) * 10) / 10);
      });
    }, 200);
    return () => window.clearInterval(id);
  }, [radar, radarDone, loading]);

  // Tick audio + timeout handling outside state updaters (StrictMode safe)
  useEffect(() => {
    if (!radar || radarDone || loading) return;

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
        setRadarStatus(`Out of time · Best threat was ${uciToSan(flipped, radar.killerUci)}`);
        setRadarShapes([
          {
            orig: radar.killerUci.slice(0, 2) as Key,
            dest: radar.killerUci.slice(2, 4) as Key,
            brush: 'green',
          },
        ]);
      } else {
        setRadarStatus(`Out of time · ${radar.targetSquares.join(', ')}`);
      }

      (async () => {
        missStreakRef.current += 1;
        if (missStreakRef.current >= 2) {
          missStreakRef.current = 0;
          const nextSec = Math.min(10, Math.round((profile.calibration.radarSeconds + 0.5) * 10) / 10);
          await updateCalibration({ radarSeconds: nextSec });
        }
        const dnaKey = radar.kind === 'NULL_MOVE_THREAT' ? 'prophylaxis' : 'blunderRadar';
        await updateSkillDna(dnaKey, -10, false, 'Tunnel Vision');
        await onRefreshData();
      })();
    }
  }, [radarTimeLeft, radar, radarDone, loading]);

  const handleRadarSquareClick = async (sq: string) => {
    if (!radar || radarDone || finishedRef.current || radar.kind !== 'HANGING_SCAN') return;
    if (radarClicks.includes(sq)) return;

    if (!radar.targetSquares.includes(sq)) {
      finishedRef.current = true;
      sfx.play('wrong');
      setRadarDone(true);
      setRadarStatus(`Miss · ${radar.targetSquares.join(', ')}`);
      missStreakRef.current += 1;
      if (missStreakRef.current >= 2) {
        missStreakRef.current = 0;
        const nextSec = Math.min(10, Math.round((profile.calibration.radarSeconds + 0.5) * 10) / 10);
        await updateCalibration({ radarSeconds: nextSec });
      }
      await updateSkillDna('blunderRadar', -10, false, 'Tunnel Vision');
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
      setRadarStatus(`Clear · ${(profile.calibration.radarSeconds - radarTimeLeft).toFixed(1)}s`);
      const nextSec = Math.max(2.5, Math.round((profile.calibration.radarSeconds - 0.5) * 10) / 10);
      await updateCalibration({ radarSeconds: nextSec });
      await updateSkillDna('blunderRadar', 18, true);
      await onRefreshData();
    } else {
      sfx.play('toggle');
    }
  };

  const handleRadarNullMove = async (from: string, to: string, promotion?: string) => {
    if (!radar || radarDone || finishedRef.current || radar.kind !== 'NULL_MOVE_THREAT') return;
    const flipped = withFlippedTurn(radar.fen);
    if (!flipped) return;
    const chess = new Chess(flipped);
    const oppColor = chess.turn() as Color;
    const mv = chess.move(promotion ? { from, to, promotion } : { from, to });
    if (!mv) return;
    const uci = moveToUci(mv);
    finishedRef.current = true;

    let accepted = uci === radar.killerUci;
    if (!accepted && radar.killerWinProbOpp !== undefined) {
      if (radar.killerIsMate) {
        if (chess.isCheckmate()) {
          accepted = true;
        } else {
          const afterEval = await stockfish.analyze(chess.fen(), {
            depth: 9,
            multiPv: 1,
            movetime: 90,
          });
          const line = afterEval.lines[0];
          if (line && line.mate !== null && line.mate < 0) {
            accepted = true;
          }
        }
      } else {
        const afterEval = await stockfish.analyze(chess.fen(), {
          depth: 9,
          multiPv: 1,
          movetime: 90,
        });
        if (afterEval.lines[0]) {
          const nextTurn = chess.turn() as Color;
          const winAfterOpp = winProbForColor(afterEval.lines[0], nextTurn, oppColor);
          const scoreAfterOpp = scoreCpForColor(afterEval.lines[0], nextTurn, oppColor);
          const cpGap = (radar.killerScoreCpOpp ?? scoreAfterOpp) - scoreAfterOpp;
          if (winAfterOpp >= radar.killerWinProbOpp - 4 && cpGap <= 120) {
            accepted = true;
          }
        }
      }
    }

    setRadarDone(true);
    if (accepted) {
      missStreakRef.current = 0;
      playChessMoveSound(mv, chess.inCheck());
      setRadarBoardFen(chess.fen());
      setRadarLastMove([from as Key, to as Key]);
      setRadarShapes(EMPTY_SHAPES);
      window.setTimeout(() => sfx.play('solve'), 120);
      setRadarStatus(`Spotted · ${mv.san}`);
      await updateSkillDna('prophylaxis', 20, true);
    } else {
      missStreakRef.current += 1;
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
        const nextSec = Math.min(10, Math.round((profile.calibration.radarSeconds + 0.5) * 10) / 10);
        await updateCalibration({ radarSeconds: nextSec });
      }
      setRadarStatus(`Missed · Best threat was ${uciToSan(flipped, radar.killerUci ?? '')}`);
      await updateSkillDna('prophylaxis', -10, false, 'Tunnel Vision');
    }
    await onRefreshData();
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
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-2 w-2 rounded-full bg-[#c8a15a] animate-ping" />
      </div>
    );
  }

  const highlightedSquares =
    radar.kind === 'HANGING_SCAN'
      ? radarDone
        ? radar.targetSquares
        : radarClicks
      : EMPTY_SQUARES;

  return (
    <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
      <div className="flex flex-col items-center">
        <ChessBoard
          fen={radarBoardFen}
          orientation={radar.orientation}
          mode={
            radarDone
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
          sizeClass="w-full max-w-[540px]"
        />
      </div>

      <div
        {...radarSwipe.bind}
        className="salon-card swipe-surface flex flex-col justify-between gap-5 rounded-sm p-5 transition-transform duration-75"
        style={{
          transform: radarSwipe.dragX < 0 ? `translateX(${radarSwipe.dragX * 0.25}px)` : undefined,
        }}
      >
        <div className="space-y-4">
          <div className="flex items-baseline justify-between gap-2 border-b border-[#c8a15a]/12 pb-3">
            <span className="font-serif text-lg font-medium text-[#f4ead8]">{radar.prompt}</span>
            <span className="shrink-0 rounded-sm border border-[#a6342f]/45 bg-[#a6342f]/15 px-2.5 py-0.5 font-mono text-xs font-semibold text-[#e58982]">
              {radarTimeLeft.toFixed(1)}s
            </span>
          </div>

          {radar.kind === 'HANGING_SCAN' && (
            <div className="flex items-center gap-2">
              {radar.targetSquares.map((sq, i) => (
                <span
                  key={sq}
                  className={`h-2.5 w-2.5 rounded-full transition ${
                    i < radarClicks.length ? 'bg-[#69a37e]' : 'bg-[#c8a15a]/25'
                  }`}
                />
              ))}
            </div>
          )}

          {radarStatus && (
            <div
              className={`rounded-sm border px-3.5 py-2.5 text-xs font-medium ${
                radarStatus.startsWith('Clear') || radarStatus.startsWith('Spotted')
                  ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                  : 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]'
              }`}
            >
              {radarStatus}
            </div>
          )}
        </div>

        <SwipeNextPill
          label={loading ? 'Generating...' : undefined}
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
