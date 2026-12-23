import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Square } from 'chess.js';
import {
  ArrowRight,
  BookOpen,
  Check,
  Compass,
  Flame,
  Gauge,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Swords,
  Zap,
} from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../components/ChessBoard';
import { db } from '../db/database';
import { computeGameOpeningReport } from '../engine/openingAccuracy';
import {
  auditGameAgainstRepertoire,
  bandLabel,
  generateDevicePatch,
  runRepertoireDoctor,
  type GameRepertoireAudit,
} from '../engine/openingClosedLoop';
import { loadCompiledRepertoire, loadOpeningManifest } from '../engine/openingLoader';
import {
  applyOpeningReview,
  buildCurveballPool,
  buildLearnQueue,
  buildReviewQueue,
  computeBandReachMap,
  computeRepertoireEfd,
  gradeOpeningMove,
  pickAdversarialOpponentMove,
  reconstructPathToNode,
  recommendBandForElo,
  TAG_LABELS,
  type CurveballItem,
} from '../engine/openingTrainer';
import { formatUciMove, useNotationStyle } from '../engine/notation';
import { applyUciMove, moveToUci } from '../engine/physics';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';
import { stockfish } from '../engine/stockfish';
import type {
  CompiledRepertoire,
  CustomRepertoireRecord,
  DeviationTagName,
  GameRecord,
  OpeningBandId,
  OpeningManifest,
  RepertoireOpponentNode,
  RepertoirePlayerNode,
  RepertoireProgressRecord,
} from '../types';

interface OpeningsArenaProps {
  games: GameRecord[];
  userElo?: number | null;
  eloSource?: GameRecord['source'] | null;
  onRefreshData?: () => Promise<void>;
}

type OpeningMode = 'learn' | 'review' | 'curveball' | 'speed' | 'gauntlet' | 'explorer';

const BAND_ORDER: OpeningBandId[] = ['b1', 'b2', 'b3', 'b4'];
const BAND_STORAGE_KEY = 'elo_go_upp_opening_band';

function parseBlueprintArrows(
  rep: CompiledRepertoire,
  fen: string
): DrawShape[] {
  const blueprints = rep.blueprints ?? [];
  if (blueprints.length === 0) return [];
  const chess = new Chess(fen);
  const shapes: DrawShape[] = [];
  const bp = blueprints[0];
  for (const home of bp.pieceHomes.slice(0, 5)) {
    const [sym, sq] = home.split('@');
    if (!sym || !sq || sq.length !== 2) continue;
    const isWhite = sym === sym.toUpperCase();
    const targetColor = rep.color === 'w' ? 'w' : 'b';
    if ((isWhite && targetColor !== 'w') || (!isWhite && targetColor !== 'b')) continue;
    const cur = chess.get(sq as Square);
    if (cur && cur.color === targetColor && cur.type === sym.toLowerCase()) {
      shapes.push({ orig: sq as Key, brush: 'green' });
    } else {
      shapes.push({ orig: sq as Key, brush: 'yellow' });
    }
  }
  return shapes;
}

export const OpeningsArena: React.FC<OpeningsArenaProps> = ({
  games,
  userElo,
  eloSource,
}) => {
  const notationStyle = useNotationStyle();
  const [manifest, setManifest] = useState<OpeningManifest | null>(null);
  const [loadingManifest, setLoadingManifest] = useState(true);
  const [selectedRepId, setSelectedRepId] = useState<string | null>(null);
  const [rep, setRep] = useState<CompiledRepertoire | null>(null);
  const [loadingRep, setLoadingRep] = useState(false);

  const [band, setBand] = useState<OpeningBandId>(() => {
    try {
      const raw = window.localStorage.getItem(BAND_STORAGE_KEY);
      if (raw === 'b1' || raw === 'b2' || raw === 'b3' || raw === 'b4') return raw;
    } catch {
      // ignore storage errors
    }
    return recommendBandForElo(userElo, eloSource);
  });

  const [mode, setMode] = useState<OpeningMode>('learn');
  const [progressRows, setProgressRows] = useState<RepertoireProgressRecord[]>([]);
  const [customReps, setCustomReps] = useState<CustomRepertoireRecord[]>([]);

  // Interactive drill state
  const [boardFen, setBoardFen] = useState<string>(new Chess().fen());
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [snapVersion, setSnapVersion] = useState(0);
  const [showBlueprint, setShowBlueprint] = useState(true);
  const [feedback, setFeedback] = useState<{
    tone: 'good' | 'warn' | 'bad' | 'info';
    text: string;
    detail?: string;
    altUci?: string;
  } | null>(null);
  const [activeNodeKey, setActiveNodeKey] = useState<string | null>(null);
  const [activeCurveball, setActiveCurveball] = useState<CurveballItem | null>(null);
  const [nodeStartTime, setNodeStartTime] = useState<number>(Date.now());
  const [sessionDone, setSessionDone] = useState(0);

  // Speed Run state
  const [speedRunning, setSpeedRunning] = useState(false);
  const [speedMoves, setSpeedMoves] = useState(0);
  const [speedErrors, setSpeedErrors] = useState(0);
  const [speedStartMs, setSpeedStartMs] = useState(0);
  const [speedSummary, setSpeedSummary] = useState<string | null>(null);

  // Gauntlet state
  const [gauntletActive, setGauntletActive] = useState(false);
  const [gauntletWinProbs, setGauntletWinProbs] = useState<number[]>([]);
  const [gauntletOffBookPlies, setGauntletOffBookPlies] = useState(0);
  const [gauntletSummary, setGauntletSummary] = useState<string | null>(null);
  const [gauntletNodeKey, setGauntletNodeKey] = useState<string | null>(null);
  const [gauntletBusy, setGauntletBusy] = useState(false);

  // Explorer / Auto-Patch state
  const [explorerKey, setExplorerKey] = useState<string | null>(null);
  const [patchingGameId, setPatchingGameId] = useState<string | null>(null);
  const [patchMsg, setPatchMsg] = useState<string | null>(null);
  const [tagStats, setTagStats] = useState<Partial<Record<DeviationTagName, { ok: number; total: number }>>>({});

  const replayTimerRef = useRef<number | null>(null);

  const clearReplayTimer = () => {
    if (replayTimerRef.current !== null) {
      window.clearTimeout(replayTimerRef.current);
      replayTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => clearReplayTimer();
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(BAND_STORAGE_KEY, band);
    } catch {
      // ignore storage errors
    }
  }, [band]);

  const reloadDb = async () => {
    try {
      const [prog, cust] = await Promise.all([
        db.repertoireProgress.toArray(),
        db.customRepertoires.toArray(),
      ]);
      setProgressRows(prog);
      setCustomReps(cust);
    } catch {
      // ignore on fresh schema
    }
  };

  useEffect(() => {
    void reloadDb();
    let cancelled = false;
    (async () => {
      setLoadingManifest(true);
      const m = await loadOpeningManifest();
      if (cancelled) return;
      setManifest(m);
      if (m && m.repertoires.length > 0) {
        setSelectedRepId((prev) => prev ?? m.repertoires[0].id);
      }
      setLoadingManifest(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selectedRepId || !manifest) return;
    const entry = manifest.repertoires.find((r) => r.id === selectedRepId);
    if (!entry) return;
    let cancelled = false;
    (async () => {
      setLoadingRep(true);
      const loaded = await loadCompiledRepertoire(entry.file);
      if (cancelled) return;
      setRep(loaded);
      if (loaded) {
        setExplorerKey(loaded.root);
        setBoardFen(loaded.nodes[loaded.root]?.fen ?? new Chess().fen());
      }
      setLoadingRep(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedRepId, manifest]);

  const progressMap = useMemo(() => {
    const map = new Map<string, RepertoireProgressRecord>();
    for (const r of progressRows) map.set(r.id, r);
    return map;
  }, [progressRows]);

  const lockedKeys = useMemo(() => {
    const s = new Set<string>();
    if (!rep) return s;
    for (const r of progressRows) {
      if (r.repId === rep.id && r.locked) s.add(r.nodeKey);
    }
    return s;
  }, [progressRows, rep]);

  const fullEfd = useMemo(() => (rep ? computeRepertoireEfd(rep, band) : 0), [rep, band]);
  const lockedEfd = useMemo(
    () => (rep ? computeRepertoireEfd(rep, band, lockedKeys) : 0),
    [rep, band, lockedKeys]
  );

  const learnQueue = useMemo(
    () => (rep ? buildLearnQueue(rep, progressMap, band, 8) : []),
    [rep, progressMap, band]
  );
  const reviewQueue = useMemo(
    () => (rep ? buildReviewQueue(rep, progressMap, band, Date.now(), 20) : []),
    [rep, progressMap, band]
  );
  const curveballPool = useMemo(() => (rep ? buildCurveballPool(rep, band, 120) : []), [rep, band]);
  const reachMap = useMemo(() => (rep ? computeBandReachMap(rep, band) : new Map<string, number>()), [rep, band]);

  const doctorWhite = useMemo(() => runRepertoireDoctor(games, 'w'), [games]);
  const doctorBlack = useMemo(() => runRepertoireDoctor(games, 'b'), [games]);

  const gameAudits = useMemo<GameRepertoireAudit[]>(() => {
    if (!rep) return [];
    const out: GameRepertoireAudit[] = [];
    for (const g of games) {
      const a = auditGameAgainstRepertoire(g, rep);
      if (a && a.exitReason !== 'completed') out.push(a);
    }
    return out.slice(0, 8);
  }, [games, rep]);

  const blueprintShapes = useMemo<DrawShape[]>(() => {
    if (!showBlueprint || !rep) return [];
    return parseBlueprintArrows(rep, boardFen);
  }, [showBlueprint, rep, boardFen]);

  const playPathAndLoad = (targetRep: CompiledRepertoire, nodeKey: string, coldStart = false) => {
    clearReplayTimer();
    const targetNode = targetRep.nodes[nodeKey];
    if (!targetNode) return;
    setActiveNodeKey(nodeKey);
    setFeedback(null);

    if (coldStart || nodeKey === targetRep.root) {
      setBoardFen(targetNode.fen);
      setLastMove(undefined);
      setNodeStartTime(Date.now());
      return;
    }

    const path = reconstructPathToNode(targetRep, nodeKey, band);
    const sim = new Chess();
    let idx = 0;
    setBoardFen(sim.fen());
    setLastMove(undefined);

    const step = () => {
      if (idx >= path.length) {
        setBoardFen(targetNode.fen);
        setNodeStartTime(Date.now());
        return;
      }
      const uci = path[idx++];
      const mv = applyUciMove(sim, uci);
      if (mv) {
        setBoardFen(sim.fen());
        setLastMove([mv.from as Key, mv.to as Key]);
      }
      replayTimerRef.current = window.setTimeout(step, idx >= path.length - 1 ? 260 : 180);
    };
    step();
  };

  // Load first card automatically when switching mode/repertoire
  useEffect(() => {
    if (!rep) return;
    clearReplayTimer();
    setFeedback(null);
    setActiveCurveball(null);
    setSpeedRunning(false);
    setGauntletActive(false);

    if (mode === 'learn' && learnQueue.length > 0) {
      playPathAndLoad(rep, learnQueue[0].key, false);
    } else if (mode === 'review' && reviewQueue.length > 0) {
      playPathAndLoad(rep, reviewQueue[0].key, reviewQueue[0].coldStart);
    } else if (mode === 'curveball' && curveballPool.length > 0) {
      const pick = curveballPool[0];
      const sim = new Chess(pick.parentFen);
      const mv = applyUciMove(sim, pick.deviationUci);
      setActiveCurveball(pick);
      setBoardFen(sim.fen());
      setLastMove(mv ? [mv.from as Key, mv.to as Key] : undefined);
      setNodeStartTime(Date.now());
    } else if (mode === 'explorer' && explorerKey && rep.nodes[explorerKey]) {
      setBoardFen(rep.nodes[explorerKey].fen);
    } else {
      setBoardFen(rep.nodes[rep.root]?.fen ?? new Chess().fen());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, rep?.id]);

  const handleSaveProgress = async (
    nodeKey: string,
    outcome: 'perfect' | 'sound_alt' | 'wrong',
    elapsedMs: number
  ) => {
    if (!rep) return;
    const id = `${rep.id}|${nodeKey}`;
    const updated = applyOpeningReview(progressMap.get(id), rep.id, nodeKey, outcome, elapsedMs);
    await db.repertoireProgress.put(updated);
    setProgressRows((prev) => {
      const rest = prev.filter((r) => r.id !== updated.id);
      return [...rest, updated];
    });
  };

  const handleOverrideMove = async (nodeKey: string, uci: string) => {
    if (!rep) return;
    const id = `${rep.id}|${nodeKey}`;
    const existing = progressMap.get(id);
    if (!existing) return;
    const next: RepertoireProgressRecord = { ...existing, overrideMoveUci: uci };
    await db.repertoireProgress.put(next);
    setProgressRows((prev) => [...prev.filter((r) => r.id !== id), next]);
    sfx.play('solve');
    setFeedback({ tone: 'good', text: `Swapped repertoire move to ${formatUciMove(boardFen, uci, notationStyle)}` });
  };

  const startSpeedRun = () => {
    if (!rep) return;
    sfx.play('toggle');
    setSpeedMoves(0);
    setSpeedErrors(0);
    setSpeedSummary(null);
    setSpeedStartMs(Date.now());
    setSpeedRunning(true);
    setFeedback(null);
    setActiveNodeKey(rep.root);
    setBoardFen(rep.nodes[rep.root].fen);
    setLastMove(undefined);
    if (rep.color === 'b') {
      const rootNode = rep.nodes[rep.root];
      if (rootNode.kind === 'opponent') {
        const oppMove = Object.keys(rootNode.children)[0];
        if (oppMove) {
          const sim = new Chess(rootNode.fen);
          const mv = applyUciMove(sim, oppMove);
          setBoardFen(sim.fen());
          setLastMove(mv ? [mv.from as Key, mv.to as Key] : undefined);
          setActiveNodeKey(rootNode.children[oppMove]);
        }
      }
    }
  };

  const startGauntlet = async () => {
    if (!rep) return;
    sfx.play('toggle');
    setGauntletSummary(null);
    setGauntletOffBookPlies(0);
    setGauntletWinProbs([52]);
    setGauntletActive(true);
    setGauntletNodeKey(rep.root);
    setFeedback(null);
    const startFen = rep.nodes[rep.root]?.fen ?? new Chess().fen();
    setBoardFen(startFen);
    setLastMove(undefined);

    if (rep.color === 'b') {
      const rootNode = rep.nodes[rep.root];
      if (rootNode.kind === 'opponent') {
        const weakness = new Map<string, number>();
        for (const r of progressRows) {
          if (r.repId === rep.id && r.attempts > 0) {
            weakness.set(r.nodeKey, 1 - r.correct / r.attempts);
          }
        }
        const oppUci = pickAdversarialOpponentMove(rootNode, band, rep.primaryBand, weakness);
        if (oppUci) {
          const sim = new Chess(rootNode.fen);
          const mv = applyUciMove(sim, oppUci);
          setBoardFen(sim.fen());
          setLastMove(mv ? [mv.from as Key, mv.to as Key] : undefined);
          setGauntletWinProbs([52, 52]);
          setGauntletNodeKey(rootNode.children[oppUci] ?? null);
        }
      }
    }
  };

  const handleBoardMove = async (from: string, to: string, promotion?: string) => {
    if (!rep || gauntletBusy) {
      setSnapVersion((v) => v + 1);
      return;
    }
    const chess = new Chess(boardFen);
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
    const playedUci = moveToUci(mv);
    const elapsedMs = Date.now() - nodeStartTime;

    // --- LEARN / REVIEW ---
    if ((mode === 'learn' || mode === 'review') && activeNodeKey) {
      const node = rep.nodes[activeNodeKey];
      if (!node || node.kind !== 'player') {
        setSnapVersion((v) => v + 1);
        return;
      }
      const override = progressMap.get(`${rep.id}|${activeNodeKey}`)?.overrideMoveUci;
      const verdict = gradeOpeningMove(node, playedUci, override);
      if (verdict.kind === 'perfect') {
        playChessMoveSound(mv, chess.inCheck());
        setBoardFen(chess.fen());
        setLastMove([from as Key, to as Key]);
        await handleSaveProgress(activeNodeKey, 'perfect', elapsedMs);
        setSessionDone((c) => c + 1);
        setFeedback({
          tone: 'good',
          text: `Perfect (${(elapsedMs / 1000).toFixed(1)}s)`,
          detail: node.explanation,
        });
      } else if (verdict.kind === 'sound_alt') {
        playChessMoveSound(mv, chess.inCheck());
        setBoardFen(chess.fen());
        setLastMove([from as Key, to as Key]);
        await handleSaveProgress(activeNodeKey, 'sound_alt', elapsedMs);
        setFeedback({
          tone: 'warn',
          text: `Sound alt (Δ${verdict.deltaWin.toFixed(2)}%) — repertoire prefers ${formatUciMove(boardFen, verdict.expectedUci, notationStyle)}`,
          altUci: playedUci,
        });
      } else {
        sfx.play('wrong');
        setSnapVersion((v) => v + 1);
        await handleSaveProgress(activeNodeKey, 'wrong', elapsedMs);
        setFeedback({
          tone: 'bad',
          text: `Best move: ${formatUciMove(boardFen, verdict.expectedUci, notationStyle)}`,
          detail: node.explanation,
        });
      }
      return;
    }

    // --- CURVEBALL ---
    if (mode === 'curveball' && activeCurveball) {
      const best = activeCurveball.decoded.replyUci;
      const ok = playedUci === best;
      const tag = activeCurveball.decoded.tagName;
      setTagStats((prev) => {
        const cur = prev[tag] ?? { ok: 0, total: 0 };
        return { ...prev, [tag]: { ok: cur.ok + (ok ? 1 : 0), total: cur.total + 1 } };
      });
      if (ok) {
        playChessMoveSound(mv, chess.inCheck());
        setBoardFen(chess.fen());
        setLastMove([from as Key, to as Key]);
        setFeedback({
          tone: 'good',
          text: `Nailed ${TAG_LABELS[tag]}! (Δ${activeCurveball.decoded.deltaWinPct.toFixed(1)}%)`,
        });
      } else {
        sfx.play('wrong');
        setSnapVersion((v) => v + 1);
        setFeedback({
          tone: 'bad',
          text: `Punish with ${formatUciMove(boardFen, best, notationStyle)} (${TAG_LABELS[tag]})`,
        });
      }
      return;
    }

    // --- SPEED RUN ---
    if (mode === 'speed' && speedRunning && activeNodeKey) {
      const node = rep.nodes[activeNodeKey];
      if (!node || node.kind !== 'player') return;
      const verdict = gradeOpeningMove(node, playedUci);
      if (verdict.kind === 'wrong') {
        sfx.play('wrong');
        setSpeedErrors((e) => e + 1);
        setSnapVersion((v) => v + 1);
        setFeedback({
          tone: 'bad',
          text: `Try ${formatUciMove(boardFen, verdict.expectedUci, notationStyle)}`,
        });
        return;
      }
      playChessMoveSound(mv, chess.inCheck());
      const nextCount = speedMoves + 1;
      setSpeedMoves(nextCount);
      setBoardFen(chess.fen());
      setLastMove([from as Key, to as Key]);

      const nextOppKey = node.next;
      if (!nextOppKey || nextCount >= 12 || !rep.nodes[nextOppKey]) {
        const totalSec = (Date.now() - speedStartMs) / 1000;
        setSpeedRunning(false);
        setSpeedSummary(
          `Finished ${nextCount} moves in ${totalSec.toFixed(1)}s (${(totalSec / Math.max(1, nextCount)).toFixed(2)}s/move · ${speedErrors} miss${speedErrors === 1 ? '' : 'es'})`
        );
        return;
      }
      const oppNode = rep.nodes[nextOppKey];
      if (oppNode.kind === 'opponent') {
        const oppUci = Object.keys(oppNode.children)[0];
        const childKey = oppUci ? oppNode.children[oppUci] : undefined;
        if (oppUci && childKey && rep.nodes[childKey]) {
          const mv2 = applyUciMove(chess, oppUci);
          setBoardFen(chess.fen());
          setLastMove(mv2 ? [mv2.from as Key, mv2.to as Key] : undefined);
          setActiveNodeKey(childKey);
          return;
        }
      }
      const totalSec = (Date.now() - speedStartMs) / 1000;
      setSpeedRunning(false);
      setSpeedSummary(`Line complete: ${nextCount} moves in ${totalSec.toFixed(1)}s`);
      return;
    }

    // --- GAUNTLET ---
    if (mode === 'gauntlet' && gauntletActive) {
      playChessMoveSound(mv, chess.inCheck());
      const nextFen = chess.fen();
      setBoardFen(nextFen);
      setLastMove([from as Key, to as Key]);

      let nextOppKey: string | null = null;
      let updatedProbs = [...gauntletWinProbs];
      const prevWhite = updatedProbs[updatedProbs.length - 1] ?? 52;
      let afterUserWhite = prevWhite;
      if (gauntletNodeKey && rep.nodes[gauntletNodeKey]?.kind === 'player') {
        const pNode = rep.nodes[gauntletNodeKey] as RepertoirePlayerNode;
        const baseWhite = rep.color === 'w' ? pNode.best.winStm : 100 - pNode.best.winStm;
        const slip = playedUci === pNode.best.uci ? 0 : pNode.alts.some((a) => a.uci === playedUci) ? 0.4 : 4.5;
        afterUserWhite = rep.color === 'w' ? baseWhite - slip : baseWhite + slip;
        afterUserWhite = Math.max(0.5, Math.min(99.5, afterUserWhite));
        nextOppKey = pNode.next;
      }
      updatedProbs.push(afterUserWhite);
      setGauntletWinProbs(updatedProbs);

      if (gauntletOffBookPlies >= 3 || chess.isGameOver() || updatedProbs.length >= 25) {
        setGauntletActive(false);
        const report = computeGameOpeningReport(updatedProbs, rep.color, 12);
        setGauntletSummary(
          report
            ? `Gauntlet Accuracy: ${report.openingAccuracyPct}% · Flawless to M${report.flawlessMoves}`
            : 'Gauntlet complete!'
        );
        return;
      }

      setGauntletBusy(true);
      try {
        if (nextOppKey && rep.nodes[nextOppKey]?.kind === 'opponent') {
          const oppNode = rep.nodes[nextOppKey] as RepertoireOpponentNode;
          const weakness = new Map<string, number>();
          for (const r of progressRows) {
            if (r.repId === rep.id && r.attempts > 0) {
              weakness.set(r.nodeKey, 1 - r.correct / r.attempts);
            }
          }
          const oppUci = pickAdversarialOpponentMove(oppNode, band, rep.primaryBand, weakness);
          if (oppUci) {
            const mv2 = applyUciMove(chess, oppUci);
            const childKey = oppNode.children[oppUci] ?? null;
            const childNode = childKey ? rep.nodes[childKey] : undefined;
            const afterOppWhite =
              childNode?.kind === 'player'
                ? rep.color === 'w'
                  ? childNode.best.winStm
                  : 100 - childNode.best.winStm
                : afterUserWhite;
            updatedProbs = [...updatedProbs, afterOppWhite];
            setGauntletWinProbs(updatedProbs);
            setBoardFen(chess.fen());
            setLastMove(mv2 ? [mv2.from as Key, mv2.to as Key] : undefined);
            setGauntletNodeKey(childKey);
            return;
          }
        }
        // Off-book fallback: matched-depth browser Stockfish
        setGauntletOffBookPlies((p) => p + 1);
        const sfRes = await stockfish.analyze(nextFen, { depth: 12, multiPv: 1, movetime: 900 });
        if (sfRes.bestMove) {
          const mv2 = applyUciMove(chess, sfRes.bestMove);
          setBoardFen(chess.fen());
          setLastMove(mv2 ? [mv2.from as Key, mv2.to as Key] : undefined);
          const w = sfRes.lines[0]?.winProbStm ?? 50;
          const nextWhite = chess.turn() === 'w' ? w : 100 - w;
          updatedProbs = [...updatedProbs, nextWhite];
          setGauntletWinProbs(updatedProbs);
        }
        setGauntletNodeKey(null);
      } finally {
        setGauntletBusy(false);
      }
      return;
    }

    setSnapVersion((v) => v + 1);
  };

  const nextCurveball = () => {
    if (curveballPool.length === 0) return;
    sfx.play('toggle');
    const pick = curveballPool[Math.floor(Math.random() * Math.min(curveballPool.length, 40))];
    const sim = new Chess(pick.parentFen);
    const mv = applyUciMove(sim, pick.deviationUci);
    setActiveCurveball(pick);
    setBoardFen(sim.fen());
    setLastMove(mv ? [mv.from as Key, mv.to as Key] : undefined);
    setFeedback(null);
    setNodeStartTime(Date.now());
  };

  const handleAutoPatch = async (audit: GameRepertoireAudit) => {
    if (!rep || patchingGameId) return;
    setPatchingGameId(audit.gameId);
    setPatchMsg(null);
    try {
      const patch = await generateDevicePatch(audit, 16);
      if (!patch) {
        setPatchMsg('Could not generate patch for this position.');
        return;
      }
      const id = `custom-${rep.id}`;
      const existing = customReps.find((c) => c.id === id);
      const next: CustomRepertoireRecord = {
        id,
        repId: rep.id,
        color: rep.color,
        name: `${rep.name} (Patches)`,
        patches: [...(existing?.patches ?? []).filter((p) => p.nodeKey !== patch.nodeKey), patch],
        updatedAt: Date.now(),
      };
      await db.customRepertoires.put(next);
      setCustomReps((prev) => [...prev.filter((c) => c.id !== id), next]);
      sfx.play('solve');
      setPatchMsg(
        `Patched M${audit.exitMoveNumber}: vs ${formatUciMove(audit.exitFen, audit.exitMoveUci ?? '', notationStyle)} → reply ${formatUciMove(patch.fen, patch.replyUci, notationStyle)} (device-grade)`
      );
    } finally {
      setPatchingGameId(null);
    }
  };

  if (loadingManifest) {
    return (
      <div className="kyoto-surface flex h-64 items-center justify-center text-sm text-[#a8b5ac]">
        Loading opening engine...
      </div>
    );
  }

  if (!manifest || manifest.repertoires.length === 0) {
    return (
      <div className="space-y-4">
        <section className="kyoto-surface space-y-3 p-6">
          <div className="flex items-center gap-2 text-[#e8ece6]">
            <BookOpen className="h-5 w-5 text-[#7fb069]" />
            <h1 className="text-lg font-semibold">Openings Engine</h1>
          </div>
          <p className="text-sm text-[#a8b5ac]">
            No compiled GM repertoire bundle is installed in <code className="font-mono text-[#d4b483]">public/openings/</code> yet.
            Once your Colab Pro A100 compile finishes and drops the bundle in, all 4 modes (Learn, Speed-Graded FSRS Review, Curveball, Gauntlet) activate instantly offline.
          </p>
          <div className="grid grid-cols-1 gap-3 pt-2 sm:grid-cols-2">
            {[doctorWhite, doctorBlack].map((doc) => (
              <div key={doc.color} className="kyoto-inset space-y-1.5 p-4 text-xs">
                <div className="flex items-center justify-between font-semibold text-[#e8ece6]">
                  <span>{doc.color === 'w' ? 'White Doctor' : 'Black Doctor'}</span>
                  <span className="font-mono text-[#d4b483]">{doc.gamesCount} games</span>
                </div>
                <div className="text-[#a8b5ac]">{doc.recommendation}</div>
                {doc.topFirstMoves.length > 0 && (
                  <div className="font-mono text-[11px] text-[#85948b]">
                    {doc.topFirstMoves.map((m) => `${m.san} (${m.count}× · ${m.scorePct}%)`).join(' · ')}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>
    );
  }

  const bandStats = rep?.bands[band];
  const activePlayerNode =
    rep && activeNodeKey && rep.nodes[activeNodeKey]?.kind === 'player'
      ? (rep.nodes[activeNodeKey] as RepertoirePlayerNode)
      : null;

  const explorerNode = rep && explorerKey ? rep.nodes[explorerKey] : null;
  const userPatchesCount = customReps.find((c) => c.repId === rep?.id)?.patches.length ?? 0;

  return (
    <div className="space-y-4">
      {/* Repertoire Shelf + Band Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {manifest.repertoires.map((entry) => {
            const active = entry.id === selectedRepId;
            return (
              <button
                key={entry.id}
                type="button"
                onClick={() => {
                  sfx.play('toggle');
                  setSelectedRepId(entry.id);
                }}
                className={`flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition cursor-pointer ${
                  active
                    ? 'bg-[#7fb069] font-semibold text-[#111614]'
                    : 'bg-[#18201c] text-[#c5d1c9] hover:bg-[#2a3730]'
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full ring-1 ring-white/25 ${
                    entry.color === 'w' ? 'bg-[#e8ece6]' : 'bg-[#111614]'
                  }`}
                />
                <span>{entry.name}</span>
              </button>
            );
          })}
        </div>

        <div className="inline-flex rounded-full bg-[#18201c] p-0.5 text-[11px]">
          {BAND_ORDER.map((b) => (
            <button
              key={b}
              type="button"
              onClick={() => {
                sfx.play('toggle');
                setBand(b);
              }}
              className={`rounded-full px-2.5 py-1 font-mono font-medium transition cursor-pointer ${
                band === b
                  ? 'bg-[#d4b483] font-semibold text-[#111614]'
                  : 'text-[#a8b5ac] hover:text-[#e8ece6]'
              }`}
            >
              {bandLabel(b)}
            </button>
          ))}
        </div>
      </div>

      {/* EFD & Coverage Strip */}
      {rep && (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
          <div className="kyoto-inset px-3 py-2">
            <div className="text-[10px] text-[#85948b]">Locked EFD</div>
            <div className="font-mono text-base font-semibold text-[#7fb069]">
              {lockedEfd.toFixed(1)} <span className="text-[11px] text-[#85948b]">/ {fullEfd.toFixed(1)}</span>
            </div>
          </div>
          <div className="kyoto-inset px-3 py-2">
            <div className="text-[10px] text-[#85948b]">New / Due</div>
            <div className="font-mono text-base font-semibold text-[#e8ece6]">
              {learnQueue.length} <span className="text-[#d4b483]">/ {reviewQueue.length}</span>
            </div>
          </div>
          <div className="kyoto-inset px-3 py-2">
            <div className="text-[10px] text-[#85948b]">In-Prep M8</div>
            <div className="font-mono text-base font-semibold text-[#d4b483]">
              {bandStats?.coverageCurve.m8 ?? '—'}%
            </div>
          </div>
          <div className="kyoto-inset px-3 py-2">
            <div className="text-[10px] text-[#85948b]">In-Prep M12</div>
            <div className="font-mono text-base font-semibold text-[#e8ece6]">
              {bandStats?.coverageCurve.m12 ?? '—'}%
            </div>
          </div>
          <div className="kyoto-inset px-3 py-2">
            <div className="text-[10px] text-[#85948b]">Nodes · Patches</div>
            <div className="font-mono text-base font-semibold text-[#c5d1c9]">
              {rep.playerNodes} <span className="text-[11px] text-[#85948b]">· {userPatchesCount}</span>
            </div>
          </div>
        </div>
      )}

      {/* Mode Tabs */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            ['learn', 'Learn', BookOpen],
            ['review', `Review (${reviewQueue.length})`, RefreshCw],
            ['curveball', 'Curveball', ShieldAlert],
            ['speed', 'Speed Run', Zap],
            ['gauntlet', 'Gauntlet', Swords],
            ['explorer', 'Explorer', Compass],
          ] as Array<[OpeningMode, string, typeof BookOpen]>
        ).map(([m, label, Icon]) => (
          <button
            key={m}
            type="button"
            onClick={() => {
              sfx.play('toggle');
              setMode(m);
            }}
            className={`flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition cursor-pointer ${
              mode === m
                ? 'bg-[#2a3730] font-semibold text-[#7fb069] ring-1 ring-[#7fb069]/40'
                : 'bg-[#18201c] text-[#a8b5ac] hover:text-[#e8ece6]'
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
          </button>
        ))}

        <button
          type="button"
          onClick={() => {
            sfx.play('toggle');
            setShowBlueprint((s) => !s);
          }}
          className={`ml-auto flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition cursor-pointer ${
            showBlueprint ? 'bg-[#d4b483]/20 text-[#d4b483]' : 'bg-[#18201c] text-[#85948b]'
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          Blueprint
        </button>
      </div>

      {/* Main Board + Panel */}
      {loadingRep || !rep ? (
        <div className="kyoto-surface flex h-64 items-center justify-center text-sm text-[#a8b5ac]">
          Loading repertoire tree...
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,520px)_1fr]">
          <div className="kyoto-surface p-3">
            <ChessBoard
              fen={boardFen}
              orientation={rep.color}
              mode={
                mode !== 'explorer' && !gauntletBusy && (mode !== 'speed' || speedRunning) && (mode !== 'gauntlet' || gauntletActive)
                  ? 'play'
                  : 'viewOnly'
              }
              interactiveColor={rep.color}
              lastMove={lastMove}
              shapes={blueprintShapes}
              boardSyncKey={snapVersion}
              onMove={handleBoardMove}
            />
          </div>

          <section className="kyoto-surface flex flex-col gap-3 p-4">
            {/* Feedback Banner */}
            {feedback && (
              <div
                className={`rounded-xl px-3.5 py-2.5 text-xs ${
                  feedback.tone === 'good'
                    ? 'bg-[#7fb069]/18 text-[#9ad082]'
                    : feedback.tone === 'warn'
                      ? 'bg-[#d4b483]/18 text-[#d4b483]'
                      : feedback.tone === 'bad'
                        ? 'bg-[#d96b52]/18 text-[#f08c75]'
                        : 'bg-[#212c26] text-[#c5d1c9]'
                }`}
              >
                <div className="flex items-center justify-between gap-2 font-semibold">
                  <span>{feedback.text}</span>
                  {feedback.altUci && activeNodeKey && (
                    <button
                      type="button"
                      onClick={() => handleOverrideMove(activeNodeKey, feedback.altUci!)}
                      className="rounded-full bg-[#d4b483] px-2 py-0.5 text-[10px] font-semibold text-[#111614] cursor-pointer"
                    >
                      Swap
                    </button>
                  )}
                </div>
                {feedback.detail && <div className="mt-1 opacity-90">{feedback.detail}</div>}
              </div>
            )}

            {/* Learn / Review Controls */}
            {(mode === 'learn' || mode === 'review') && (
              <div className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[#e8ece6]">
                    {mode === 'learn' ? 'Reach-Ordered Learn' : 'Speed-Graded FSRS Review'}
                  </span>
                  <span className="font-mono text-[11px] text-[#85948b]">
                    {sessionDone} done · Lock &lt;3s
                  </span>
                </div>
                {activePlayerNode && (
                  <div className="kyoto-inset space-y-1.5 p-3">
                    <div className="flex items-center justify-between font-mono text-[11px] text-[#a8b5ac]">
                      <span>Move {Math.floor(activePlayerNode.ply / 2) + 1}</span>
                      <span>
                        Reach {Math.round((reachMap.get(activeNodeKey ?? '') ?? 0) * 100)}% · Δ≤{rep.deltaMaxWinPct}%
                      </span>
                    </div>
                    {mode === 'learn' && (
                      <div className="text-[#d6dfd9]">
                        Play{' '}
                        <span className="font-mono font-semibold text-[#7fb069]">
                          {formatUciMove(activePlayerNode.fen, activePlayerNode.best.uci, notationStyle)}
                        </span>
                        {activePlayerNode.explanation ? ` — ${activePlayerNode.explanation}` : ''}
                      </div>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const q = mode === 'learn' ? learnQueue : reviewQueue;
                      const next = q.find((i) => i.key !== activeNodeKey) ?? q[0];
                      if (next) playPathAndLoad(rep, next.key, mode === 'review' && 'coldStart' in next ? Boolean(next.coldStart) : false);
                    }}
                    className="flex h-9 items-center gap-1.5 rounded-full bg-[#7fb069] px-4 font-semibold text-[#111614] cursor-pointer"
                  >
                    Next Position
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}

            {/* Curveball Controls */}
            {mode === 'curveball' && (
              <div className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[#e8ece6]">Variation-Immunity Curveball</span>
                  {activeCurveball && (
                    <span className="rounded-full bg-[#d4b483]/18 px-2 py-0.5 text-[10px] font-semibold text-[#d4b483]">
                      {TAG_LABELS[activeCurveball.decoded.tagName]}
                    </span>
                  )}
                </div>
                <p className="text-[#a8b5ac]">
                  Punish bad deviations or play clean GM autopilot against off-tree moves.
                </p>
                <button
                  type="button"
                  onClick={nextCurveball}
                  className="flex h-9 items-center gap-1.5 rounded-full bg-[#7fb069] px-4 font-semibold text-[#111614] cursor-pointer"
                >
                  Next Curveball
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
                {Object.keys(tagStats).length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {Object.entries(tagStats).map(([t, st]) => (
                      <span
                        key={t}
                        className="rounded-full bg-[#18201c] px-2.5 py-1 font-mono text-[10px] text-[#c5d1c9]"
                      >
                        {TAG_LABELS[t as DeviationTagName]} {st?.ok}/{st?.total}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Speed Run Controls */}
            {mode === 'speed' && (
              <div className="space-y-2.5 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-[#e8ece6]">
                  <Gauge className="h-4 w-4 text-[#d4b483]" />
                  <span>Speed Run (Target ≤ 2s/move)</span>
                </div>
                <div className="font-mono text-[11px] text-[#a8b5ac]">
                  Moves: {speedMoves} · Misses: {speedErrors}
                </div>
                {speedSummary && <div className="kyoto-inset p-3 text-[#7fb069]">{speedSummary}</div>}
                <button
                  type="button"
                  onClick={startSpeedRun}
                  className="flex h-9 items-center gap-1.5 rounded-full bg-[#7fb069] px-4 font-semibold text-[#111614] cursor-pointer"
                >
                  <Flame className="h-3.5 w-3.5" />
                  {speedRunning ? 'Restart' : 'Start Speed Run'}
                </button>
              </div>
            )}

            {/* Gauntlet Controls */}
            {mode === 'gauntlet' && (
              <div className="space-y-2.5 text-xs">
                <div className="font-semibold text-[#e8ece6]">Adversarial Blind Gauntlet</div>
                <p className="text-[#a8b5ac]">
                  Opponent hunts your lowest-accuracy branches through Move 12 (+3 off-book plies with matched-depth Stockfish).
                </p>
                {gauntletSummary && (
                  <div className="kyoto-inset p-3 font-mono text-[#7fb069]">{gauntletSummary}</div>
                )}
                <button
                  type="button"
                  disabled={gauntletBusy}
                  onClick={startGauntlet}
                  className="flex h-9 items-center gap-1.5 rounded-full bg-[#d96b52] px-4 font-semibold text-[#111614] disabled:opacity-40 cursor-pointer"
                >
                  <Swords className="h-3.5 w-3.5" />
                  {gauntletBusy ? 'Thinking...' : gauntletActive ? 'Restart Gauntlet' : 'Start Gauntlet'}
                </button>
              </div>
            )}

            {/* Explorer / Auto-Patch */}
            {mode === 'explorer' && (
              <div className="space-y-3 text-xs">
                <div className="font-semibold text-[#e8ece6]">DAG Explorer &amp; Real-Game Auto-Patch</div>
                {explorerNode?.kind === 'player' && (
                  <div className="kyoto-inset space-y-1.5 p-3">
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-semibold text-[#7fb069]">
                        Best: {formatUciMove(explorerNode.fen, explorerNode.best.uci, notationStyle)} (Δ{explorerNode.best.deltaWin.toFixed(2)}%)
                      </span>
                      {explorerNode.next && (
                        <button
                          type="button"
                          onClick={() => {
                            setExplorerKey(explorerNode.next!);
                            setBoardFen(rep.nodes[explorerNode.next!].fen);
                          }}
                          className="rounded-full bg-[#212c26] px-2.5 py-0.5 text-[10px] text-[#e8ece6] cursor-pointer"
                        >
                          Step →
                        </button>
                      )}
                    </div>
                    {explorerNode.explanation && <div className="text-[#a8b5ac]">{explorerNode.explanation}</div>}
                  </div>
                )}
                {explorerNode?.kind === 'opponent' && (
                  <div className="flex flex-wrap gap-1.5">
                    {Object.entries(explorerNode.children).map(([uci, ck]) => {
                      const p = (explorerNode.probs[band] ?? explorerNode.probs[rep.primaryBand] ?? {})[uci] ?? 0;
                      return (
                        <button
                          key={uci}
                          type="button"
                          onClick={() => {
                            setExplorerKey(ck);
                            setBoardFen(rep.nodes[ck].fen);
                          }}
                          className="rounded-full bg-[#18201c] px-2.5 py-1 font-mono text-[11px] text-[#e8ece6] hover:bg-[#2a3730] cursor-pointer"
                        >
                          {formatUciMove(explorerNode.fen, uci, notationStyle)}{' '}
                          <span className="text-[#7fb069]">{Math.round(p * 100)}%</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {patchMsg && <div className="rounded-lg bg-[#7fb069]/15 px-3 py-2 text-[#9ad082]">{patchMsg}</div>}

                {gameAudits.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    <div className="text-[11px] font-semibold text-[#d4b483]">Deviations from Your Synced Games</div>
                    {gameAudits.map((a) => (
                      <div key={a.gameId} className="kyoto-inset flex items-center justify-between gap-2 px-3 py-2">
                        <div className="min-w-0 truncate">
                          <span className="font-medium text-[#e8ece6]">{a.opponent}</span>
                          <span className="ml-1.5 font-mono text-[10px] text-[#85948b]">
                            M{a.exitMoveNumber} ({a.exitReason === 'user_deviation' ? 'you' : 'opp'})
                          </span>
                        </div>
                        {a.exitReason === 'opponent_deviation' ? (
                          <button
                            type="button"
                            disabled={patchingGameId === a.gameId}
                            onClick={() => handleAutoPatch(a)}
                            className="shrink-0 rounded-full bg-[#7fb069] px-2.5 py-1 text-[10px] font-semibold text-[#111614] cursor-pointer"
                          >
                            {patchingGameId === a.gameId ? 'Patching...' : 'Auto-Patch'}
                          </button>
                        ) : (
                          <span className="shrink-0 inline-flex items-center gap-1 text-[10px] text-[#f08c75]">
                            <Check className="h-3 w-3" /> Re-drill
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
};
