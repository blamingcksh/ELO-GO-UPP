import React, { useEffect, useState } from 'react';
import { Chess, type Square } from 'chess.js';
import { Eye, EyeOff } from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../components/ChessBoard';
import { SwipeNextPill, SwipeVerdictRail } from '../components/GestureControls';
import { InteractiveLinePlayer } from '../components/InteractiveLinePlayer';
import { BAIT_DRILLS, CORE_CORPUS } from '../data/tacticsCorpus';
import { updateCalibration, updateSkillDna } from '../db/database';
import { applyUciMove, computeBoardPhysics, moveToUci, oppositeColor, uciToSan, withFlippedTurn } from '../engine/physics';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';
import { scoreCpForColor, stockfish, winProbForColor } from '../engine/stockfish';
import { useSwipe } from '../hooks/useGestures';
import type { BaitDrillItem, Color, SkillProfileRecord } from '../types';

type GymMode = 'viz' | 'radar' | 'bait';

interface CognitiveGymProps {
  profile: SkillProfileRecord;
  onRefreshData: () => Promise<void>;
}

interface VizChallenge {
  startFen: string;
  orientation: Color;
  sanList: string[];
  moveLabels: Array<{ prefix: string; san: string }>;
  pvUci: string[];
  targetSquares: Square[];
  prompt: string;
  finalFen: string;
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

const PIECE_NAMES: Record<string, string> = {
  p: 'Pawn',
  n: 'Knight',
  b: 'Bishop',
  r: 'Rook',
  q: 'Queen',
  k: 'King',
};

function shuffleArray<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function buildVizChallenge(targetPlyDepth: number): Promise<VizChallenge> {
  const candidates = CORE_CORPUS.filter((c) => c.pvUci.length >= 3);
  const pool = candidates.length > 0 ? candidates : CORE_CORPUS;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  const chess = new Chess(chosen.fen);
  const orientation = chess.turn() as Color;
  const sim = new Chess(chosen.fen);
  const sanList: string[] = [];
  const moveLabels: Array<{ prefix: string; san: string }> = [];
  const pvUci: string[] = [];
  let lastMovedType: 'p' | 'n' | 'b' | 'r' | 'q' | 'k' = 'q';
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
    sanList.push(mv.san);
    moveLabels.push({
      prefix: mv.color === 'w' ? `${moveNum}.` : i === 0 ? `${moveNum}...` : '',
      san: mv.san,
    });
    pvUci.push(moveToUci(mv));
    lastMovedType = mv.piece;
    lastMovedColor = mv.color;
  }

  const phys = computeBoardPhysics(sim.fen(), orientation);
  const allUndefended = Array.from(new Set([...phys.enemyUndefendedSquares, ...phys.undefendedSquares]));

  if (allUndefended.length > 0) {
    return {
      startFen: chosen.fen,
      orientation,
      sanList,
      moveLabels,
      pvUci,
      targetSquares: allUndefended,
      prompt: 'Tap any undefended piece after these moves',
      finalFen: sim.fen(),
    };
  }

  const matching = sim.findPiece({ type: lastMovedType, color: lastMovedColor });
  const colorLabel = lastMovedColor === 'w' ? 'White' : 'Black';
  const pieceLabel = PIECE_NAMES[lastMovedType] ?? 'Piece';
  if (matching.length > 0) {
    return {
      startFen: chosen.fen,
      orientation,
      sanList,
      moveLabels,
      pvUci,
      targetSquares: matching,
      prompt: `Where is ${matching.length > 1 ? 'a' : 'the'} ${colorLabel} ${pieceLabel} after these moves?`,
      finalFen: sim.fen(),
    };
  }

  const oppKing = sim.findPiece({ type: 'k', color: orientation === 'w' ? 'b' : 'w' });
  return {
    startFen: chosen.fen,
    orientation,
    sanList,
    moveLabels,
    pvUci,
    targetSquares: oppKing,
    prompt: `Where is their King after these moves?`,
    finalFen: sim.fen(),
  };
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

async function buildRadarChallenge(preferNullMove: boolean): Promise<RadarChallenge> {
  if (preferNullMove) {
    const candidates = shuffleArray(
      CORE_CORPUS.filter((c) => {
        if (c.pvUci.length < 2) return false;
        const flipped = withFlippedTurn(c.fen);
        if (!flipped) return false;
        const oppColor = new Chess(flipped).turn() as Color;
        return countNonKingPieces(flipped, oppColor) >= 2;
      })
    );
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

  const withUndefended = CORE_CORPUS.filter((c) => {
    const t = new Chess(c.fen).turn() as Color;
    const phys = computeBoardPhysics(c.fen, t);
    const targets = new Set([...phys.enemyUndefendedSquares, ...phys.undefendedSquares]);
    return targets.size >= 1 && targets.size <= 4;
  });
  const pick =
    withUndefended[Math.floor(Math.random() * withUndefended.length)] ?? CORE_CORPUS[0];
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

export const CognitiveGym: React.FC<CognitiveGymProps> = ({ profile, onRefreshData }) => {
  const [mode, setMode] = useState<GymMode>('viz');

  // === VIZ MAXXER ===
  const [viz, setViz] = useState<VizChallenge | null>(null);
  const [vizLoading, setVizLoading] = useState(false);
  const [vizRevealed, setVizRevealed] = useState(false);
  const [vizReplayFen, setVizReplayFen] = useState<string | null>(null);
  const [vizLastMove, setVizLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [vizReplayShapes, setVizReplayShapes] = useState<DrawShape[]>([]);
  const [vizStatus, setVizStatus] = useState<string | null>(null);
  const [vizStreak, setVizStreak] = useState(0);

  // === RADAR ===
  const [radar, setRadar] = useState<RadarChallenge | null>(null);
  const [radarBoardFen, setRadarBoardFen] = useState<string>(new Chess().fen());
  const [radarLastMove, setRadarLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [radarShapes, setRadarShapes] = useState<DrawShape[]>([]);
  const [radarClicks, setRadarClicks] = useState<string[]>([]);
  const [radarTimeLeft, setRadarTimeLeft] = useState(profile.calibration.radarSeconds);
  const [radarDone, setRadarDone] = useState(false);
  const [radarStatus, setRadarStatus] = useState<string | null>(null);
  const [radarRound, setRadarRound] = useState(0);

  // === BAIT ===
  const [shuffledBaits, setShuffledBaits] = useState<BaitDrillItem[]>(() =>
    shuffleArray(BAIT_DRILLS)
  );
  const [baitIdx, setBaitIdx] = useState(0);
  const bait: BaitDrillItem = shuffledBaits[baitIdx % shuffledBaits.length];
  const [baitPhase, setBaitPhase] = useState<'VERDICT' | 'PROVE_REFUTE' | 'DONE'>('VERDICT');
  const [baitFen, setBaitFen] = useState(bait.fen);
  const [baitLastMove, setBaitLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [baitReplayShapes, setBaitReplayShapes] = useState<DrawShape[]>([]);
  const [baitRefuteStep, setBaitRefuteStep] = useState(0);
  const [baitWrongCount, setBaitWrongCount] = useState(0);
  const [baitTimeLeft, setBaitTimeLeft] = useState(profile.calibration.baitSeconds);
  const [baitStatus, setBaitStatus] = useState<string | null>(null);

  const loadNextViz = async (depth: number) => {
    setVizLoading(true);
    setVizRevealed(false);
    setVizReplayFen(null);
    setVizLastMove(undefined);
    setVizReplayShapes([]);
    setVizStatus(null);
    try {
      const next = await buildVizChallenge(depth);
      setViz(next);
    } finally {
      setVizLoading(false);
    }
  };

  useEffect(() => {
    if (!viz && !vizLoading) {
      loadNextViz(profile.calibration.vizPlyDepth);
    }
  }, []);

  useEffect(() => {
    if (mode !== 'radar' || radar) return;
    loadNextRadar(0);
  }, [mode]);

  const loadNextRadar = async (nextRound: number) => {
    setRadarDone(false);
    setRadarClicks([]);
    setRadarStatus(null);
    setRadarLastMove(undefined);
    setRadarShapes([]);
    setRadarTimeLeft(profile.calibration.radarSeconds);
    const ch = await buildRadarChallenge(nextRound % 2 === 1);
    setRadar(ch);
    setRadarBoardFen(
      ch.kind === 'NULL_MOVE_THREAT' ? (withFlippedTurn(ch.fen) ?? ch.fen) : ch.fen
    );
  };

  useEffect(() => {
    if (mode !== 'radar' || !radar || radarDone) return;
    const id = window.setInterval(() => {
      setRadarTimeLeft((t) => {
        if (t <= 0.2) {
          sfx.play('wrong');
          setRadarDone(true);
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
          return 0;
        }
        const next = Math.max(0, Math.round((t - 0.2) * 10) / 10);
        if (next <= 2.0 && Math.abs(next - Math.round(next)) < 0.05) {
          sfx.play('tick');
        }
        return next;
      });
    }, 200);
    return () => window.clearInterval(id);
  }, [mode, radar, radarDone]);

  useEffect(() => {
    if (mode !== 'bait' || baitPhase === 'DONE') return;
    const id = window.setInterval(() => {
      setBaitTimeLeft((t) => {
        if (t <= 1) {
          sfx.play('wrong');
          setBaitPhase('DONE');
          setBaitStatus(bait.explanation);
          return 0;
        }
        const next = t - 1;
        if (next <= 3) sfx.play('tick');
        return next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [mode, baitPhase, bait.id]);

  const cycleFog = async () => {
    sfx.play('toggle');
    const order: Array<'ghost' | 'blind' | 'none'> = ['ghost', 'blind', 'none'];
    const idx = order.indexOf(profile.calibration.vizFogMode);
    await updateCalibration({ vizFogMode: order[(idx + 1) % order.length] });
    await onRefreshData();
  };

  const handleVizSquareClick = async (sq: string) => {
    if (!viz || vizRevealed) return;
    setVizRevealed(true);
    const hit = viz.targetSquares.includes(sq as Square);
    if (hit) {
      sfx.play('solve');
      const nextStreak = vizStreak + 1;
      setVizStreak(nextStreak);
      setVizStatus(`Exact · ${sq}`);
      if (nextStreak >= 2 && profile.calibration.vizPlyDepth < 8) {
        await updateCalibration({ vizPlyDepth: profile.calibration.vizPlyDepth + 1 });
        setVizStreak(0);
      }
      await updateSkillDna('plyDepth', 20, true);
    } else {
      sfx.play('wrong');
      setVizStreak(0);
      setVizStatus(`Drift · expected ${viz.targetSquares.join(', ')}`);
      if (profile.calibration.vizPlyDepth > 3) {
        await updateCalibration({ vizPlyDepth: profile.calibration.vizPlyDepth - 1 });
      }
      await updateSkillDna('plyDepth', -10, false, 'Horizon Cut-off');
    }
    await onRefreshData();
  };

  const handleRadarSquareClick = async (sq: string) => {
    if (!radar || radarDone || radar.kind !== 'HANGING_SCAN') return;
    if (radarClicks.includes(sq)) return;

    if (!radar.targetSquares.includes(sq)) {
      sfx.play('wrong');
      setRadarDone(true);
      setRadarStatus(`Miss · ${radar.targetSquares.join(', ')}`);
      await updateSkillDna('blunderRadar', -10, false, 'Tunnel Vision');
      await onRefreshData();
      return;
    }

    const next = [...radarClicks, sq];
    setRadarClicks(next);
    if (next.length >= radar.targetSquares.length) {
      sfx.play('solve');
      setRadarDone(true);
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
    if (!radar || radarDone || radar.kind !== 'NULL_MOVE_THREAT') return;
    const flipped = withFlippedTurn(radar.fen);
    if (!flipped) return;
    const chess = new Chess(flipped);
    const oppColor = chess.turn() as Color;
    const mv = chess.move(promotion ? { from, to, promotion } : { from, to });
    if (!mv) return;
    const uci = moveToUci(mv);

    let accepted = uci === radar.killerUci;
    if (!accepted && radar.killerWinProbOpp !== undefined) {
      if (radar.killerIsMate) {
        if (chess.isCheckmate()) {
          accepted = true;
        } else {
          const afterEval = await stockfish.analyze(chess.fen(), { depth: 9, multiPv: 1, movetime: 90 });
          const line = afterEval.lines[0];
          if (line && line.mate !== null && line.mate < 0) {
            accepted = true;
          }
        }
      } else {
        const afterEval = await stockfish.analyze(chess.fen(), { depth: 9, multiPv: 1, movetime: 90 });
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
      playChessMoveSound(mv, chess.inCheck());
      setRadarBoardFen(chess.fen());
      setRadarLastMove([from as Key, to as Key]);
      setRadarShapes([]);
      window.setTimeout(() => sfx.play('solve'), 120);
      setRadarStatus(`Spotted · ${mv.san}`);
      await updateSkillDna('prophylaxis', 20, true);
    } else {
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
      setRadarStatus(`Missed · Best threat was ${uciToSan(flipped, radar.killerUci ?? '')}`);
      await updateSkillDna('prophylaxis', -10, false, 'Tunnel Vision');
    }
    await onRefreshData();
  };

  const selectBaitDrill = (nextIdx: number) => {
    let deck = shuffledBaits;
    let idx = nextIdx;
    if (nextIdx >= deck.length) {
      deck = shuffleArray(BAIT_DRILLS);
      setShuffledBaits(deck);
      idx = 0;
    }
    const next = deck[idx];
    setBaitIdx(idx);
    setBaitPhase('VERDICT');
    setBaitFen(next.fen);
    setBaitLastMove(undefined);
    setBaitReplayShapes([]);
    setBaitRefuteStep(0);
    setBaitWrongCount(0);
    setBaitTimeLeft(profile.calibration.baitSeconds);
    setBaitStatus(null);
  };

  const handleBaitVerdict = async (claimSound: boolean) => {
    if (baitPhase !== 'VERDICT') return;
    if (claimSound === bait.isSound) {
      if (!bait.isSound) {
        const sim = new Chess(bait.fen);
        const temptMv = applyUciMove(sim, bait.temptingUci);
        if (temptMv) playChessMoveSound(temptMv, sim.inCheck());
        setBaitFen(sim.fen());
        setBaitLastMove([
          bait.temptingUci.slice(0, 2) as Key,
          bait.temptingUci.slice(2, 4) as Key,
        ]);
        setBaitRefuteStep(0);
        setBaitWrongCount(0);
        setBaitTimeLeft(profile.calibration.baitSeconds);
        setBaitPhase('PROVE_REFUTE');
        setBaitStatus('Right — it is a trap! Play the punishing move.');
      } else {
        sfx.play('solve');
        setBaitPhase('DONE');
        setBaitStatus(`Real move · ${bait.explanation}`);
        await updateSkillDna('baitResistance', 18, true);
        await onRefreshData();
      }
    } else {
      sfx.play('wrong');
      setBaitPhase('DONE');
      setBaitStatus(`Wrong · ${bait.explanation}`);
      await updateSkillDna('baitResistance', -12, false, 'Hope Chess');
      await onRefreshData();
    }
  };

  const handleBaitRefuteMove = async (from: string, to: string, promotion?: string) => {
    if (baitPhase !== 'PROVE_REFUTE') return;
    const chess = new Chess(baitFen);
    const mv = chess.move(promotion ? { from, to, promotion } : { from, to });
    if (!mv) return;
    const uci = moveToUci(mv);
    if (uci !== bait.refutationPvUci[baitRefuteStep]) {
      sfx.play('wrong');
      const nextWrong = baitWrongCount + 1;
      setBaitWrongCount(nextWrong);
      await updateSkillDna('baitResistance', -6, false, 'Hope Chess');
      if (nextWrong >= 2) {
        setBaitPhase('DONE');
        setBaitStatus('Out of tries · Step through how to punish it below.');
      } else {
        setBaitStatus(`${mv.san} is wrong (1 try left)`);
      }
      await onRefreshData();
      return;
    }

    playChessMoveSound(mv, chess.inCheck());
    setBaitLastMove([from as Key, to as Key]);

    if (baitRefuteStep + 1 >= bait.refutationPvUci.length || chess.isGameOver()) {
      window.setTimeout(() => sfx.play('solve'), 120);
      setBaitFen(chess.fen());
      setBaitPhase('DONE');
      setBaitStatus(`Refuted · ${bait.explanation}`);
      await updateSkillDna('baitResistance', 24, true);
      await onRefreshData();
      return;
    }

    const oppUci = bait.refutationPvUci[baitRefuteStep + 1];
    const oppMv = oppUci ? applyUciMove(chess, oppUci) : null;
    if (oppUci && oppMv) {
      window.setTimeout(() => playChessMoveSound(oppMv, chess.inCheck()), 110);
      setBaitFen(chess.fen());
      setBaitLastMove([oppUci.slice(0, 2) as Key, oppUci.slice(2, 4) as Key]);
      if (baitRefuteStep + 2 >= bait.refutationPvUci.length || chess.isGameOver()) {
        window.setTimeout(() => sfx.play('solve'), 220);
        setBaitPhase('DONE');
        setBaitStatus(`Refuted · ${bait.explanation}`);
        await updateSkillDna('baitResistance', 24, true);
      } else {
        setBaitRefuteStep(baitRefuteStep + 2);
        setBaitStatus(`${mv.san} · finish line`);
      }
    } else {
      window.setTimeout(() => sfx.play('solve'), 120);
      setBaitFen(chess.fen());
      setBaitPhase('DONE');
      setBaitStatus(`Refuted · ${bait.explanation}`);
      await updateSkillDna('baitResistance', 24, true);
    }
    await onRefreshData();
  };

  const vizSwipe = useSwipe({
    onSwipeLeft: () => loadNextViz(profile.calibration.vizPlyDepth),
    disabled: vizLoading,
  });

  const radarSwipe = useSwipe({
    onSwipeLeft: () => {
      const nextR = radarRound + 1;
      setRadarRound(nextR);
      loadNextRadar(nextR);
    },
  });

  const baitSwipe = useSwipe({
    onSwipeLeft: () => {
      if (baitPhase === 'VERDICT') handleBaitVerdict(false);
      else selectBaitDrill(baitIdx + 1);
    },
    onSwipeRight: () => {
      if (baitPhase === 'VERDICT') handleBaitVerdict(true);
    },
  });

  const baitArrow: DrawShape[] =
    baitPhase === 'VERDICT'
      ? [
          {
            orig: bait.temptingUci.slice(0, 2) as DrawShape['orig'],
            dest: bait.temptingUci.slice(2, 4) as DrawShape['dest'],
            brush: 'yellow',
          },
        ]
      : [];

  return (
    <div className="space-y-5">
      {/* Mode Switch */}
      <div className="flex items-center justify-between">
        <div className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#16110d] p-0.5">
          {(
            [
              { id: 'viz', label: `Look Ahead · ${profile.calibration.vizPlyDepth}` },
              { id: 'radar', label: `Spot Loose · ${profile.calibration.radarSeconds}s` },
              { id: 'bait', label: `Trap or Real · ${profile.calibration.baitSeconds}s` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                if (mode !== tab.id) sfx.play('toggle');
                setMode(tab.id);
              }}
              className={`rounded-xs px-3.5 py-1.5 text-xs font-medium transition cursor-pointer ${
                mode === tab.id
                  ? 'bg-[#2a2018] text-[#f4ead8]'
                  : 'text-[#8c7b67] hover:text-[#dfd2bc]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {mode === 'viz' && (
          <button
            type="button"
            onClick={cycleFog}
            title="Tap to cycle veil"
            className="flex items-center gap-1.5 rounded-sm border border-[#c8a15a]/25 bg-[#1b1511] px-3 py-1.5 text-xs font-medium text-[#dfbe7a] transition hover:border-[#c8a15a]/55 cursor-pointer"
          >
            {profile.calibration.vizFogMode === 'blind' ? (
              <EyeOff className="h-3.5 w-3.5" />
            ) : (
              <Eye className="h-3.5 w-3.5" />
            )}
            <span className="capitalize">
              {profile.calibration.vizFogMode === 'ghost'
                ? 'Blur'
                : profile.calibration.vizFogMode === 'blind'
                  ? 'Hidden'
                  : 'Clear'}
            </span>
          </button>
        )}
      </div>

      {/* MODE 1: VISUALIZATION */}
      {mode === 'viz' && viz && (
        <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
          <div className="flex flex-col items-center">
            <ChessBoard
              fen={vizRevealed ? (vizReplayFen ?? viz.finalFen) : viz.startFen}
              orientation={viz.orientation}
              mode={vizRevealed ? 'viewOnly' : 'selectSquare'}
              fogMode={vizRevealed ? 'none' : profile.calibration.vizFogMode}
              lastMove={vizRevealed ? vizLastMove : undefined}
              shapes={vizRevealed ? vizReplayShapes : []}
              highlightedSquares={vizRevealed && (!vizReplayFen || vizReplayFen === viz.finalFen) ? viz.targetSquares : []}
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
                      className="salon-inset rounded-sm px-3 py-1.5 font-mono text-sm font-medium text-[#f4ead8]"
                    >
                      {m.prefix && <span className="mr-1.5 text-[#8a7a67]">{m.prefix}</span>}
                      {m.san}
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
                    setVizReplayShapes(step.nextArrow ? [step.nextArrow] : []);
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
              label={vizLoading ? 'Generating...' : 'Swipe left for next'}
              disabled={vizLoading}
              onNext={() => loadNextViz(profile.calibration.vizPlyDepth)}
            />
          </div>
        </div>
      )}

      {/* MODE 2: RADAR */}
      {mode === 'radar' && radar && (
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
              highlightedSquares={
                radar.kind === 'HANGING_SCAN'
                  ? radarDone
                    ? radar.targetSquares
                    : radarClicks
                  : []
              }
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
              <div className="flex items-baseline justify-between border-b border-[#c8a15a]/12 pb-3">
                <span className="font-serif text-lg font-medium text-[#f4ead8]">{radar.prompt}</span>
                <span className="rounded-sm border border-[#a6342f]/45 bg-[#a6342f]/15 px-2.5 py-0.5 font-mono text-xs font-semibold text-[#e58982]">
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
              label="Swipe left for next"
              onNext={() => {
                const nextR = radarRound + 1;
                setRadarRound(nextR);
                loadNextRadar(nextR);
              }}
            />
          </div>
        </div>
      )}

      {/* MODE 3: BAIT REFUTER */}
      {mode === 'bait' && (
        <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
          <div className="flex flex-col items-center">
            <ChessBoard
              fen={baitFen}
              orientation={
                baitPhase === 'PROVE_REFUTE'
                  ? oppositeColor(new Chess(bait.fen).turn() as Color)
                  : (new Chess(bait.fen).turn() as Color)
              }
              mode={baitPhase === 'PROVE_REFUTE' ? 'play' : 'viewOnly'}
              lastMove={baitPhase === 'VERDICT' ? undefined : baitLastMove}
              shapes={baitPhase === 'VERDICT' ? baitArrow : baitPhase === 'DONE' ? baitReplayShapes : []}
              onMove={handleBaitRefuteMove}
              sizeClass="w-full max-w-[540px]"
            />
          </div>

          <div
            {...baitSwipe.bind}
            className="salon-card swipe-surface flex flex-col justify-between gap-5 rounded-sm p-5 transition-transform duration-75"
            style={{
              transform: baitSwipe.dragX !== 0 ? `translateX(${baitSwipe.dragX * 0.2}px)` : undefined,
            }}
          >
            <div className="space-y-4">
              <div className="flex items-baseline justify-between border-b border-[#c8a15a]/12 pb-3">
                <span className="font-serif text-xl font-semibold text-[#f4ead8]">{bait.title}</span>
                <span className="rounded-sm border border-[#c8a15a]/35 bg-[#c8a15a]/12 px-2.5 py-0.5 font-mono text-xs font-semibold text-[#dfbe7a]">
                  {baitTimeLeft}s
                </span>
              </div>

              {baitPhase === 'VERDICT' && (
                <SwipeVerdictRail
                  onSound={() => handleBaitVerdict(true)}
                  onRefute={() => handleBaitVerdict(false)}
                />
              )}

              {baitStatus && (
                <div
                  className={`rounded-sm border px-3.5 py-2.5 text-xs ${
                    baitStatus.startsWith('Real') || baitStatus.startsWith('Refuted')
                      ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
                      : baitStatus.startsWith('Right') || baitStatus.includes('finish')
                        ? 'border-[#c8a15a]/35 bg-[#c8a15a]/12 text-[#ebd5a7]'
                        : 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]'
                  }`}
                >
                  {baitStatus}
                </div>
              )}

              {baitPhase === 'DONE' && (
                <InteractiveLinePlayer
                  baseFen={bait.fen}
                  pvUci={bait.isSound ? bait.refutationPvUci : [bait.temptingUci, ...bait.refutationPvUci]}
                  initialStep={bait.isSound ? 1 : 2}
                  label={bait.isSound ? 'Why it works — step live' : 'How to punish it — step live'}
                  tone={bait.isSound ? 'good' : 'danger'}
                  onStepChange={(step) => {
                    setBaitFen(step.fen);
                    setBaitLastMove(step.lastMove);
                    setBaitReplayShapes(step.nextArrow ? [step.nextArrow] : []);
                  }}
                />
              )}
            </div>

            {baitPhase === 'DONE' && (
              <SwipeNextPill
                label="Swipe left for next"
                onNext={() => selectBaitDrill(baitIdx + 1)}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
};
