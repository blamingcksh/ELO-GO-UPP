import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import {
  ArrowLeftRight,
  Bookmark,
  Dices,
  FileText,
  Layers,
  Play,
  RotateCcw,
  Swords,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { createEmptyCard } from 'ts-fsrs';
import { ChessBoard } from '../components/ChessBoard';
import {
  closestSfPreset,
  EngineOpponentControl,
  MAIA_ELO_OPTIONS,
  STOCKFISH_ELO_OPTIONS,
} from '../components/EngineOpponentControl';
import { InteractiveLinePlayer, type ReplayStep } from '../components/InteractiveLinePlayer';
import { db, updateSkillDna } from '../db/database';
import { extractFingerprint } from '../engine/isomorphism';
import { normalizeEloForMaia } from '../engine/maiaAdapter';
import { maiaEngine } from '../engine/maiaEngine';
import { lookupMaiaOpeningBook } from '../engine/maiaOpeningBook';
import {
  formatMoveSequence,
  formatOpeningLeakLine,
  formatPvLine,
  formatUciMove,
  useNotationStyle,
} from '../engine/notation';
import { detectOpeningLeaks, normalizePositionFen, type OpeningLeakNode } from '../engine/openingLeaks';
import { loadCompiledRepertoire, loadOpeningManifest } from '../engine/openingLoader';
import {
  applyUciMove,
  computeBoardPhysics,
  createChessFromPgnStart,
  moveToUci,
  oppositeColor,
} from '../engine/physics';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';
import { computePostReviewCoolingMs } from '../engine/srsCore';
import { scoreCpForColor, stockfish, type EngineLine } from '../engine/stockfish';
import type {
  Color,
  CustomRepertoirePatch,
  CustomRepertoireRecord,
  GameRecord,
  MomentRecord,
  NoveltyRecord,
  NoveltyTelemetry,
} from '../types';

interface NoveltyForgeProps {
  novelties: NoveltyRecord[];
  games: GameRecord[];
  moments: MomentRecord[];
  userElo?: number | null;
  eloSource?: GameRecord['source'] | null;
  pendingLeak?: OpeningLeakNode | null;
  onClearPendingLeak?: () => void;
  onRefreshData: () => Promise<void>;
}

const EMPTY_SHAPES: DrawShape[] = [];
const LAB_MAIA_ELO_KEY = 'elo_go_upp_lab_maia_elo';
const LAB_SF_ELO_KEY = 'elo_go_upp_lab_sf_elo';

function readInitialMaiaElo(
  userElo?: number | null,
  eloSource?: GameRecord['source'] | null
): number {
  try {
    const raw = window.localStorage.getItem(LAB_MAIA_ELO_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 1100 && parsed <= 1900) {
        return Math.min(1900, Math.max(1100, Math.round(parsed / 100) * 100));
      }
    }
  } catch {
    // ignore storage errors
  }
  const normalized = normalizeEloForMaia(userElo, eloSource);
  const clamped = Math.min(1900, Math.max(1100, Math.round(normalized / 100) * 100));
  return MAIA_ELO_OPTIONS.includes(clamped as (typeof MAIA_ELO_OPTIONS)[number]) ? clamped : 1500;
}

function readInitialSfElo(userElo?: number | null): number | 'max' {
  try {
    const raw = window.localStorage.getItem(LAB_SF_ELO_KEY);
    if (raw === 'max') return 'max';
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 800 && parsed <= 2600) {
        return STOCKFISH_ELO_OPTIONS.includes(parsed) ? parsed : closestSfPreset(parsed);
      }
    }
  } catch {
    // ignore storage errors
  }
  return closestSfPreset(userElo ?? 1500);
}

function generateFreestyleFen(): string {
  const rank = Array<string>(8).fill('');
  const darkSquares = [0, 2, 4, 6];
  const lightSquares = [1, 3, 5, 7];

  const b1 = darkSquares[Math.floor(Math.random() * darkSquares.length)];
  const b2 = lightSquares[Math.floor(Math.random() * lightSquares.length)];
  rank[b1] = 'B';
  rank[b2] = 'B';

  const emptyAfterBishops = () =>
    rank.map((v, i) => (v === '' ? i : -1)).filter((i) => i !== -1);

  const e1 = emptyAfterBishops();
  rank[e1[Math.floor(Math.random() * e1.length)]] = 'Q';

  const e2 = emptyAfterBishops();
  rank[e2[Math.floor(Math.random() * e2.length)]] = 'N';

  const e3 = emptyAfterBishops();
  rank[e3[Math.floor(Math.random() * e3.length)]] = 'N';

  const rem = emptyAfterBishops();
  rank[rem[0]] = 'R';
  rank[rem[1]] = 'K';
  rank[rem[2]] = 'R';

  const whiteRow = rank.join('');
  const blackRow = whiteRow.toLowerCase();
  return `${blackRow}/pppppppp/8/8/8/8/PPPPPPPP/${whiteRow} w - - 0 1`;
}

export const NoveltyForge: React.FC<NoveltyForgeProps> = ({
  novelties,
  games,
  moments,
  userElo,
  eloSource,
  pendingLeak,
  onClearPendingLeak,
  onRefreshData,
}) => {
  const notationStyle = useNotationStyle();
  const [is960, setIs960] = useState(false);
  const [startFen, setStartFen] = useState<string>(new Chess().fen());
  const [fen, setFen] = useState<string>(startFen);
  const [movesUci, setMovesUci] = useState<string[]>([]);
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [sparMode, setSparMode] = useState(false);
  const [sparEngine, setSparEngine] = useState<'stockfish' | 'maia'>(() =>
    maiaEngine.isReady() ? 'maia' : 'stockfish'
  );
  const [maiaReady, setMaiaReady] = useState(() => maiaEngine.isReady());

  useEffect(() => {
    return maiaEngine.onStatusChange((st) => {
      const ready = st.enabled && st.state === 'ready';
      setMaiaReady(ready);
      if (!ready) setSparEngine('stockfish');
    });
  }, []);
  const [userColor, setUserColor] = useState<Color>('w');
  const [boardOrientation, setBoardOrientation] = useState<Color>('w');
  const [snapVersion, setSnapVersion] = useState(0);

  const [verdict, setVerdict] = useState<NoveltyRecord['soundnessVerdict']>('SOUND');
  const [evalCp, setEvalCp] = useState<number>(20);
  const [topLines, setTopLines] = useState<EngineLine[]>([]);
  const [refutationPv, setRefutationPv] = useState<string[]>([]);
  const [previewStep, setPreviewStep] = useState<ReplayStep | null>(null);
  const [previewLineLabel, setPreviewLineLabel] = useState<string>('Previewing line');
  const [previewResetKey, setPreviewResetKey] = useState(0);
  const [telemetry, setTelemetry] = useState<NoveltyTelemetry>({
    tempoEfficiency: 100,
    mobilityDelta: 0,
    centerControl: 0,
    kingRingRisk: 0,
  });
  const [analyzing, setAnalyzing] = useState(false);
  const [sparringReply, setSparringReply] = useState(false);
  const [evalDepth, setEvalDepth] = useState<number>(0);
  const [maiaHumanMoves, setMaiaHumanMoves] = useState<Array<{ uci: string; prob: number }>>([]);
  const [maiaTargetElo, setMaiaTargetElo] = useState<number>(() =>
    readInitialMaiaElo(userElo, eloSource)
  );
  const [sfTargetElo, setSfTargetElo] = useState<number | 'max'>(() =>
    readInitialSfElo(userElo)
  );

  useEffect(() => {
    try {
      window.localStorage.setItem(LAB_MAIA_ELO_KEY, String(maiaTargetElo));
    } catch {
      // ignore storage errors
    }
  }, [maiaTargetElo]);

  useEffect(() => {
    try {
      window.localStorage.setItem(LAB_SF_ELO_KEY, String(sfTargetElo));
    } catch {
      // ignore storage errors
    }
  }, [sfTargetElo]);

  useEffect(() => {
    if (is960 || !maiaReady) {
      setMaiaHumanMoves([]);
      return;
    }
    let cancelled = false;
    void maiaEngine.predict(fen, maiaTargetElo, maiaTargetElo).then((pred) => {
      if (cancelled || !pred) return;
      setMaiaHumanMoves(pred.moves.slice(0, 4));
    });
    return () => {
      cancelled = true;
    };
  }, [maiaTargetElo, fen, is960, maiaReady]);
  const [weaponName, setWeaponName] = useState('');
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [activeLeak, setActiveLeak] = useState<OpeningLeakNode | null>(null);
  const [leakFixPv, setLeakFixPv] = useState<string[]>([]);
  const [leakQueuedMsg, setLeakQueuedMsg] = useState<string | null>(null);
  const [showImportBox, setShowImportBox] = useState(false);
  const [importInput, setImportInput] = useState('');
  const [importError, setImportError] = useState<string | null>(null);

  const evalSeqRef = useRef(0);
  const analyzeAbortRef = useRef<AbortController | null>(null);
  const sparSeqRef = useRef(0);
  const sparAbortRef = useRef<AbortController | null>(null);
  const sparInFlightRef = useRef(false);

  const cancelSparring = () => {
    sparSeqRef.current++;
    sparAbortRef.current?.abort();
    sparAbortRef.current = null;
    sparInFlightRef.current = false;
    setSparringReply(false);
  };

  useEffect(() => {
    stockfish.setChess960(is960).catch(() => undefined);
  }, [is960]);

  useEffect(() => {
    return () => {
      evalSeqRef.current++;
      analyzeAbortRef.current?.abort();
      cancelSparring();
      stockfish.setChess960(false).catch(() => undefined);
    };
  }, []);

  const applyEngineLines = (
    currentFen: string,
    turn: Color,
    targetColor: Color,
    baseStartFen: string,
    lines: EngineLine[],
    depth: number
  ) => {
    setTopLines(lines);
    setEvalDepth(depth);
    const top = lines[0];
    const cpUser = top ? scoreCpForColor(top, turn, targetColor) : 0;
    setEvalCp(cpUser);

    const nextVerdict: NoveltyRecord['soundnessVerdict'] =
      cpUser >= -65 ? 'SOUND' : cpUser >= -160 ? 'SHARP_GAMBIT' : 'BUSTED';
    setVerdict(nextVerdict);
    setRefutationPv(nextVerdict === 'BUSTED' ? (top?.pv.slice(0, 6) ?? []) : []);

    const physUser = computeBoardPhysics(currentFen, targetColor);
    const physEnemy = computeBoardPhysics(currentFen, oppositeColor(targetColor));
    const physStart = computeBoardPhysics(baseStartFen, targetColor);
    const mobilityDelta = physUser.mobility - physStart.mobility;
    const tempoEfficiency = Math.max(
      30,
      Math.min(
        100,
        Math.round(75 + mobilityDelta * 2 + physUser.centerControl * 3 - Math.max(0, -cpUser) / 15)
      )
    );

    const pressureRisk =
      Math.max(0, physEnemy.kingRingPressure) * 14 +
      physEnemy.openKingFiles * 12 +
      physUser.hangingSquares.length * 18;
    const kingRingRisk = Math.max(0, Math.min(100, Math.round(pressureRisk)));

    setTelemetry({
      tempoEfficiency,
      mobilityDelta,
      centerControl: physUser.centerControl,
      kingRingRisk,
    });
  };

  const evaluateCurrentPosition = async (
    currentFen: string,
    targetColor: Color = userColor,
    baseStartFen: string = startFen,
    freestyle: boolean = is960
  ) => {
    const seq = ++evalSeqRef.current;
    analyzeAbortRef.current?.abort();
    const controller = new AbortController();
    analyzeAbortRef.current = controller;
    setAnalyzing(true);
    setEvalDepth(0);

    try {
      const turn = new Chess(currentFen).turn() as Color;
      const res = await stockfish.analyze(currentFen, {
        depth: 18,
        multiPv: 3,
        movetime: 4000,
        is960: freestyle,
        signal: controller.signal,
        onProgress: (lines, d) => {
          if (seq !== evalSeqRef.current) return;
          applyEngineLines(currentFen, turn, targetColor, baseStartFen, lines, d);
        },
      });
      if (seq !== evalSeqRef.current) return [];

      const finalDepth = res.lines[0]?.depth ?? 0;
      applyEngineLines(currentFen, turn, targetColor, baseStartFen, res.lines, finalDepth);
      return res.lines[0]?.pv.slice(0, 6) ?? [];
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return [];
      return [];
    } finally {
      if (seq === evalSeqRef.current) {
        setAnalyzing(false);
        analyzeAbortRef.current = null;
      }
    }
  };

  const loadOpeningLeak = async (leak: OpeningLeakNode) => {
    cancelSparring();
    const freshStart = new Chess().fen();
    const sim = new Chess(freshStart);
    for (const u of leak.movesUci) {
      applyUciMove(sim, u);
    }
    const finalUci = leak.movesUci[leak.movesUci.length - 1];
    setIs960(false);
    setSparMode(false);
    setUserColor(leak.userColor);
    setBoardOrientation(leak.userColor);
    setStartFen(freshStart);
    setFen(sim.fen());
    setMovesUci(leak.movesUci);
    setLastMove(
      finalUci && finalUci.length >= 4
        ? [finalUci.slice(0, 2) as Key, finalUci.slice(2, 4) as Key]
        : undefined
    );
    setPreviewStep(null);
    setPreviewResetKey((k) => k + 1);
    setSavedNotice(null);
    setActiveLeak(leak);
    setLeakQueuedMsg(null);
    setLeakFixPv(leak.suggestedPvUci ?? []);

    const topPv = await evaluateCurrentPosition(sim.fen(), leak.userColor, freshStart, false);
    if (topPv.length > 0) {
      setLeakFixPv(topPv);
    }
  };

  useEffect(() => {
    if (!pendingLeak) return;
    loadOpeningLeak(pendingLeak);
    onClearPendingLeak?.();
  }, [pendingLeak?.id]);

  const computeSparringReply = async (
    targetFen: string,
    plyCount: number,
    freestyle: boolean,
    signal: AbortSignal
  ): Promise<string | null> => {
    let reply: string | null = null;
    if (!freestyle && sparEngine === 'maia' && maiaEngine.isReady()) {
      const hasBook = Boolean(lookupMaiaOpeningBook(targetFen, maiaTargetElo));
      if (hasBook || plyCount >= 8) {
        reply = await maiaEngine.pickHumanMove(targetFen, maiaTargetElo);
        if (signal.aborted) return null;
      } else {
        // Off-book during Maia-2's untrained early-ply window: use calibrated Stockfish development
        reply = await stockfish.getSparringMove(targetFen, {
          targetElo: Math.max(1000, Math.min(1900, maiaTargetElo - 150)),
          movetime: 300,
          is960: false,
          signal,
        });
        if (signal.aborted) return null;
      }
    }
    if (!reply) {
      if (sfTargetElo === 'max') {
        const res = await stockfish.analyze(targetFen, {
          depth: 12,
          multiPv: 1,
          movetime: 1200,
          is960: freestyle,
          signal,
        });
        reply = res.bestMove;
      } else {
        reply = await stockfish.getSparringMove(targetFen, {
          targetElo: sfTargetElo,
          movetime: 400,
          is960: freestyle,
          signal,
        });
      }
    }
    return reply;
  };

  useEffect(() => {
    if (!sparMode || sparInFlightRef.current) return;
    let chess: Chess;
    try {
      chess = new Chess(fen);
    } catch {
      return;
    }
    if (chess.isGameOver() || chess.turn() === userColor) return;

    const sparSeq = ++sparSeqRef.current;
    sparAbortRef.current?.abort();
    const sparCtrl = new AbortController();
    sparAbortRef.current = sparCtrl;
    sparInFlightRef.current = true;
    const fenSnapshot = fen;
    const movesSnapshot = movesUci;
    const colorSnapshot = userColor;
    const startSnapshot = startFen;
    const freestyleSnapshot = is960;

    setSparringReply(true);
    (async () => {
      try {
        const reply = await computeSparringReply(
          fenSnapshot,
          movesSnapshot.length,
          freestyleSnapshot,
          sparCtrl.signal
        );
        if (sparSeq !== sparSeqRef.current || sparCtrl.signal.aborted || !reply) return;
        const replyMv = applyUciMove(chess, reply);
        if (replyMv) {
          playChessMoveSound(replyMv, chess.inCheck());
          setFen(chess.fen());
          setMovesUci([...movesSnapshot, reply]);
          setLastMove([reply.slice(0, 2) as Key, reply.slice(2, 4) as Key]);
          sparInFlightRef.current = false;
          sparAbortRef.current = null;
          setSparringReply(false);
          void evaluateCurrentPosition(chess.fen(), colorSnapshot, startSnapshot, freestyleSnapshot);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
      } finally {
        if (sparSeq === sparSeqRef.current) {
          sparInFlightRef.current = false;
          sparAbortRef.current = null;
          setSparringReply(false);
        }
      }
    })();
  }, [sparMode, userColor, fen, startFen, movesUci.length, is960, sparEngine, maiaTargetElo, sfTargetElo]);

  const handleMove = async (from: string, to: string, promotion?: string) => {
    if (sparringReply) {
      setSnapVersion((v) => v + 1);
      return;
    }
    const chess = new Chess(fen);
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

    // Immediately cancel any deeper background eval on the old position
    analyzeAbortRef.current?.abort();

    const shouldReply = sparMode && !chess.isGameOver() && chess.turn() !== userColor;
    if (shouldReply) {
      // Mark sparring in-flight BEFORE setFen so the sparMode effect never double-triggers
      sparInFlightRef.current = true;
    }

    playChessMoveSound(mv, chess.inCheck());
    const uci = moveToUci(mv);
    const nextFen = chess.fen();
    const nextUcis = [...movesUci, uci];

    setFen(nextFen);
    setMovesUci(nextUcis);
    setLastMove([from as Key, to as Key]);
    setPreviewStep(null);
    setSavedNotice(null);

    if (shouldReply) {
      const sparSeq = ++sparSeqRef.current;
      sparAbortRef.current?.abort();
      const sparCtrl = new AbortController();
      sparAbortRef.current = sparCtrl;
      setSparringReply(true);
      try {
        const reply = await computeSparringReply(
          nextFen,
          nextUcis.length,
          is960,
          sparCtrl.signal
        );
        if (sparSeq !== sparSeqRef.current || sparCtrl.signal.aborted) return;
        const replyMv = reply ? applyUciMove(chess, reply) : null;
        if (reply && replyMv) {
          window.setTimeout(() => playChessMoveSound(replyMv, chess.inCheck()), 90);
          setFen(chess.fen());
          setMovesUci([...nextUcis, reply]);
          setLastMove([reply.slice(0, 2) as Key, reply.slice(2, 4) as Key]);
          sparInFlightRef.current = false;
          sparAbortRef.current = null;
          setSparringReply(false);
          void evaluateCurrentPosition(chess.fen(), userColor);
          return;
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
      } finally {
        if (sparSeq === sparSeqRef.current) {
          sparInFlightRef.current = false;
          sparAbortRef.current = null;
          setSparringReply(false);
        }
      }
    }

    void evaluateCurrentPosition(nextFen, userColor);
  };

  const jumpToPly = async (plyCount: number) => {
    if (sparringReply) return;
    analyzeAbortRef.current?.abort();
    cancelSparring();
    sfx.play('toggle');
    const nextUcis = movesUci.slice(0, plyCount);
    const sim = new Chess(startFen);
    for (const u of nextUcis) {
      applyUciMove(sim, u);
    }
    const lastUci = nextUcis[nextUcis.length - 1];
    setFen(sim.fen());
    setMovesUci(nextUcis);
    setLastMove(
      lastUci && lastUci.length >= 4
        ? [lastUci.slice(0, 2) as Key, lastUci.slice(2, 4) as Key]
        : undefined
    );
    setPreviewStep(null);
    setPreviewResetKey((k) => k + 1);
    setSavedNotice(null);

    if (nextUcis.length === 0) {
      evalSeqRef.current++;
      setAnalyzing(false);
      setEvalDepth(0);
      setMaiaHumanMoves([]);
      setEvalCp(20);
      setTopLines([]);
      setVerdict('SOUND');
      setRefutationPv([]);
      setTelemetry({
        tempoEfficiency: 100,
        mobilityDelta: 0,
        centerControl: 0,
        kingRingRisk: 0,
      });
    } else {
      void evaluateCurrentPosition(sim.fen(), userColor);
    }
  };

  const handleStepBack = async () => {
    if (movesUci.length === 0 || sparringReply) return;
    const stepCount =
      sparMode && movesUci.length >= 2 && new Chess(fen).turn() === userColor ? 2 : 1;
    await jumpToPly(Math.max(0, movesUci.length - stepCount));
  };

  const resetBoard = (use960: boolean, nextColor: Color = userColor) => {
    evalSeqRef.current++;
    analyzeAbortRef.current?.abort();
    cancelSparring();
    const freshFen = use960 ? generateFreestyleFen() : new Chess().fen();
    setAnalyzing(false);
    setEvalDepth(0);
    setMaiaHumanMoves([]);
    setIs960(use960);
    setUserColor(nextColor);
    setBoardOrientation(nextColor);
    setStartFen(freshFen);
    setFen(freshFen);
    setMovesUci([]);
    setLastMove(undefined);
    setTopLines([]);
    setRefutationPv([]);
    setPreviewStep(null);
    setPreviewResetKey((k) => k + 1);
    setEvalCp(20);
    setVerdict('SOUND');
    setTelemetry({
      tempoEfficiency: 100,
      mobilityDelta: 0,
      centerControl: 0,
      kingRingRisk: 0,
    });
    setSavedNotice(null);
    setActiveLeak(null);
    setLeakFixPv([]);
    setLeakQueuedMsg(null);
    setSnapVersion((v) => v + 1);
  };

  const handleLoadFenOrPgn = async () => {
    const raw = importInput.trim();
    if (!raw) return;
    setImportError(null);
    try {
      // Try FEN first
      if (raw.split(' ').length >= 4 && raw.includes('/')) {
        const c = new Chess(raw);
        evalSeqRef.current++;
        analyzeAbortRef.current?.abort();
        cancelSparring();
        setAnalyzing(false);
        setIs960(false);
        setSparMode(false);
        setStartFen(c.fen());
        setFen(c.fen());
        setMovesUci([]);
        setLastMove(undefined);
        setPreviewStep(null);
        setShowImportBox(false);
        setImportInput('');
        await evaluateCurrentPosition(c.fen(), userColor, c.fen(), false);
        return;
      }
    } catch {
      // Fall through to PGN parse
    }
    try {
      const c = new Chess();
      c.loadPgn(raw);
      const history = c.history({ verbose: true });
      const baseSim = createChessFromPgnStart(raw);
      const baseFen = baseSim.fen();
      const ucis: string[] = [];
      for (const mv of history) {
        baseSim.move(mv);
        ucis.push(moveToUci(mv));
      }
      const lastUci = ucis[ucis.length - 1];
      evalSeqRef.current++;
      analyzeAbortRef.current?.abort();
      cancelSparring();
      setAnalyzing(false);
      setIs960(false);
      setSparMode(false);
      setStartFen(baseFen);
      setFen(baseSim.fen());
      setMovesUci(ucis);
      setLastMove(
        lastUci && lastUci.length >= 4
          ? [lastUci.slice(0, 2) as Key, lastUci.slice(2, 4) as Key]
          : undefined
      );
      setPreviewStep(null);
      setShowImportBox(false);
      setImportInput('');
      await evaluateCurrentPosition(baseSim.fen(), userColor, baseFen, false);
    } catch {
      setImportError('Invalid FEN or PGN text.');
    }
  };

  const handleSaveArsenal = async () => {
    if (movesUci.length === 0) return;
    const movesKey = movesUci.join(' ');
    const alreadySaved = novelties.some(
      (n) => n.startFen === startFen && n.movesUci.join(' ') === movesKey
    );
    const defaultName = `${is960 ? 'Freestyle ' : ''}${formatPvLine(startFen, movesUci, notationStyle, { maxMoves: 3 })}`;
    const rec: NoveltyRecord = {
      id: `nov-${Date.now()}`,
      name: weaponName.trim() || defaultName,
      startFen,
      movesUci,
      is960,
      userColor,
      soundnessVerdict: verdict,
      evalCp,
      telemetry,
      refutationPv: refutationPv.length > 0 ? refutationPv : undefined,
      createdAt: Date.now(),
    };
    await db.novelties.put(rec);
    sfx.play('solve');
    if (!alreadySaved && movesUci.length >= 4 && (verdict === 'SOUND' || verdict === 'SHARP_GAMBIT')) {
      await updateSkillDna('prophylaxis', 12, true);
    }
    setWeaponName('');
    setSavedNotice(alreadySaved ? 'Saved copy' : 'Saved');
    await onRefreshData();
  };

  const handleDeleteArsenal = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    sfx.play('toggle');
    await db.novelties.delete(id);
    await onRefreshData();
  };

  const verdictColor =
    verdict === 'SOUND'
      ? 'bg-[#7fb069]/18 text-[#9ad082]'
      : verdict === 'SHARP_GAMBIT'
        ? 'bg-[#d4b483]/18 text-[#d4b483]'
        : 'bg-[#d96b52]/18 text-[#f08c75]';

  const verdictLabel =
    verdict === 'SOUND' ? 'Good' : verdict === 'SHARP_GAMBIT' ? 'Risky' : 'Losing';

  const colorLeaks = useMemo(
    () => detectOpeningLeaks(games, moments, { color: userColor, limit: 5 }),
    [games, moments, userColor]
  );

  const displayMoves = useMemo(
    () => formatMoveSequence(startFen, movesUci, notationStyle),
    [startFen, movesUci, notationStyle]
  );
  const currentTurn = useMemo(() => new Chess(fen).turn() as Color, [fen]);
  const previewShapes = useMemo<DrawShape[]>(
    () => (previewStep?.nextArrow ? [previewStep.nextArrow] : EMPTY_SHAPES),
    [previewStep?.nextArrow]
  );

  const formatLineEval = (line: EngineLine): string => {
    if (line.mate !== null) {
      const m = currentTurn === userColor ? line.mate : -line.mate;
      return m >= 0 ? `#+${m}` : `#${m}`;
    }
    const cp = scoreCpForColor(line, currentTurn, userColor);
    return cp >= 0 ? `+${(cp / 100).toFixed(2)}` : (cp / 100).toFixed(2);
  };

  return (
    <div className="space-y-4">
      {/* Kyoto Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              sfx.play('toggle');
              const nextColor: Color = userColor === 'w' ? 'b' : 'w';
              setUserColor(nextColor);
              setBoardOrientation(nextColor);
              if (movesUci.length > 0) evaluateCurrentPosition(fen, nextColor);
            }}
            aria-label={`Side: ${userColor === 'w' ? 'White' : 'Black'}`}
            className="flex h-8 items-center gap-2 rounded-full bg-[#18201c] px-3 text-xs font-medium text-[#e8ece6] transition hover:bg-[#2a3730] cursor-pointer"
          >
            <span
              className={`h-2.5 w-2.5 rounded-full ring-1 ring-white/25 ${
                userColor === 'w' ? 'bg-[#e8ece6]' : 'bg-[#111614]'
              }`}
            />
            {userColor === 'w' ? 'White' : 'Black'}
          </button>

          <div className="inline-flex rounded-full bg-[#18201c] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => {
                if (!is960) return;
                sfx.play('toggle');
                resetBoard(false);
              }}
              className={`rounded-full px-3 py-1 font-medium transition cursor-pointer ${
                !is960 ? 'bg-[#2a3730] text-[#e8ece6]' : 'text-[#a8b5ac] hover:text-[#e8ece6]'
              }`}
            >
              Std
            </button>
            <button
              type="button"
              onClick={() => {
                sfx.play('toggle');
                resetBoard(true);
              }}
              className={`flex items-center gap-1 rounded-full px-3 py-1 font-medium transition cursor-pointer ${
                is960 ? 'bg-[#7fb069] font-semibold text-[#111614]' : 'text-[#a8b5ac] hover:text-[#e8ece6]'
              }`}
            >
              <Dices className="h-3 w-3" />
              960
            </button>
          </div>

          {is960 && (
            <button
              type="button"
              onClick={() => {
                sfx.play('toggle');
                resetBoard(true);
              }}
              title="New random back-rank"
              className="h-8 rounded-full bg-[#212c26] px-3 text-xs font-medium text-[#d4b483] hover:bg-[#2a3730] cursor-pointer"
            >
              Shuffle
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              sfx.play('toggle');
              setSparMode((s) => {
                if (s) cancelSparring();
                return !s;
              });
            }}
            className={`flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition cursor-pointer ${
              sparMode
                ? 'bg-[#d96b52]/20 text-[#f08c75]'
                : 'bg-[#18201c] text-[#c5d1c9] hover:bg-[#2a3730] hover:text-[#e8ece6]'
            }`}
          >
            <Swords className="h-3.5 w-3.5" />
            vs Engine
          </button>

          {sparMode && (
            <EngineOpponentControl
              engine={sparEngine}
              maiaReady={maiaReady}
              maiaElo={maiaTargetElo}
              sfElo={sfTargetElo}
              disableMaia={is960}
              onChangeEngine={setSparEngine}
              onChangeMaiaElo={setMaiaTargetElo}
              onChangeSfElo={setSfTargetElo}
            />
          )}

          <button
            type="button"
            onClick={() => {
              sfx.play('toggle');
              setShowImportBox((s) => !s);
              setImportError(null);
            }}
            title="Paste FEN or PGN"
            className={`flex h-8 items-center gap-1 rounded-full px-3 text-xs font-medium transition cursor-pointer ${
              showImportBox
                ? 'bg-[#7fb069] font-semibold text-[#111614]'
                : 'bg-[#18201c] text-[#c5d1c9] hover:bg-[#2a3730] hover:text-[#e8ece6]'
            }`}
          >
            <FileText className="h-3.5 w-3.5" />
            FEN/PGN
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <span className={`rounded-full px-3 py-1 font-mono text-xs font-semibold ${verdictColor}`}>
            {evalCp >= 0 ? `+${(evalCp / 100).toFixed(2)}` : (evalCp / 100).toFixed(2)}
          </span>
          <button
            type="button"
            onClick={() => {
              sfx.play('toggle');
              setBoardOrientation((o) => (o === 'w' ? 'b' : 'w'));
            }}
            title="Flip board"
            aria-label="Flip board"
            className="flex h-8 w-8 items-center justify-center rounded-full bg-[#18201c] text-[#c5d1c9] hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={movesUci.length === 0 || sparringReply}
            onClick={handleStepBack}
            title="Undo move"
            aria-label="Undo move"
            className="flex h-8 w-8 items-center justify-center rounded-full bg-[#18201c] text-[#c5d1c9] hover:bg-[#2a3730] hover:text-[#e8ece6] disabled:opacity-35 cursor-pointer"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              sfx.play('toggle');
              resetBoard(is960);
            }}
            title="Reset board"
            aria-label="Reset board"
            className="flex h-8 w-8 items-center justify-center rounded-full bg-[#18201c] text-[#c5d1c9] hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {showImportBox && (
        <div className="kyoto-surface space-y-2 p-3 text-xs">
          <div className="flex gap-2">
            <input
              type="text"
              value={importInput}
              onChange={(e) => setImportInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleLoadFenOrPgn();
              }}
              placeholder="Paste FEN or PGN moves..."
              className="kyoto-inset w-full px-3.5 py-2 font-mono text-xs text-[#e8ece6] placeholder-[#68756d] focus:outline-none focus:ring-2 focus:ring-[#7fb069]/45"
            />
            <button
              type="button"
              onClick={handleLoadFenOrPgn}
              className="shrink-0 rounded-full bg-[#7fb069] px-4 py-2 font-semibold text-[#111614] hover:brightness-105 cursor-pointer"
            >
              Load
            </button>
          </div>
          {importError && <div className="text-[#f08c75]">{importError}</div>}
        </div>
      )}

      {/* Board-First Lab */}
      <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
        <div className="flex w-full flex-col items-center">
          <ChessBoard
            fen={previewStep ? previewStep.fen : fen}
            orientation={boardOrientation}
            mode={previewStep || sparringReply ? 'viewOnly' : 'play'}
            interactiveColor={sparMode ? userColor : 'both'}
            lastMove={previewStep ? previewStep.lastMove : lastMove}
            shapes={previewShapes}
            onMove={handleMove}
            boardSyncKey={snapVersion}
            sizeClass="w-full max-w-[540px]"
          />
          {is960 && (
            <div className="mt-2 text-[11px] text-[#85948b]">
              Freestyle · castling off
            </div>
          )}
          {previewStep && (
            <div className="mt-2.5 flex w-full max-w-[540px] items-center justify-between rounded-full bg-[#d96b52]/20 px-4 py-1.5 text-xs text-[#f08c75]">
              <span>
                {previewLineLabel} · {previewStep.index}
              </span>
              <button
                type="button"
                onClick={() => {
                  sfx.play('toggle');
                  setPreviewStep(null);
                  setPreviewResetKey((k) => k + 1);
                }}
                className="font-semibold text-[#e8ece6] hover:text-[#7fb069] cursor-pointer"
              >
                Live board
              </button>
            </div>
          )}
          {displayMoves.length > 0 && (
            <div className="mt-2.5 flex w-full max-w-[540px] flex-wrap gap-1 font-mono text-xs text-[#a8b5ac]">
              {displayMoves.map((mv, idx) => (
                <button
                  key={mv.ply}
                  type="button"
                  disabled={sparringReply}
                  onClick={() => jumpToPly(idx + 1)}
                  title={`Step ${idx + 1}`}
                  className="whitespace-nowrap rounded-lg px-1.5 py-0.5 hover:bg-[#18201c] hover:text-[#e8ece6] cursor-pointer"
                >
                  {mv.prefix && <span className="mr-1 text-[#85948b]">{mv.prefix}</span>}
                  {mv.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="kyoto-surface min-w-0 space-y-4 p-5">
          <div className="flex items-baseline justify-between gap-2">
            <div className="flex items-baseline gap-2">
              <span className="text-base font-semibold text-[#e8ece6]">
                {sparringReply ? 'Replying...' : analyzing ? 'Deepening...' : verdictLabel}
              </span>
              {evalDepth > 0 && (
                <span className="font-mono text-[11px] text-[#85948b]">d{evalDepth}</span>
              )}
            </div>
            {savedNotice && <span className="text-xs font-medium text-[#9ad082]">{savedNotice}</span>}
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-2">
            <div title="Tempo efficiency retained per move" className="kyoto-inset p-3">
              <div className="text-[11px] text-[#85948b]">Speed</div>
              <div className="mt-0.5 font-mono text-lg font-semibold text-[#e8ece6]">
                {movesUci.length === 0 ? '—' : `${telemetry.tempoEfficiency}%`}
              </div>
            </div>
            <div title="Legal move activity delta" className="kyoto-inset p-3">
              <div className="text-[11px] text-[#85948b]">Activity</div>
              <div className="mt-0.5 font-mono text-lg font-semibold text-[#7fb069]">
                {telemetry.mobilityDelta >= 0 ? `+${telemetry.mobilityDelta}` : telemetry.mobilityDelta}
              </div>
            </div>
            <div title="Controlled central squares out of 8" className="kyoto-inset p-3">
              <div className="text-[11px] text-[#85948b]">Center</div>
              <div className="mt-0.5 font-mono text-lg font-semibold text-[#d4b483]">
                {telemetry.centerControl}/8
              </div>
            </div>
            <div title="King ring danger score" className="kyoto-inset p-3">
              <div className="text-[11px] text-[#85948b]">King Risk</div>
              <div className="mt-0.5 font-mono text-lg font-semibold text-[#d96b52]">
                {telemetry.kingRingRisk}%
              </div>
            </div>
          </div>

          {topLines.length > 0 && (
            <div className="space-y-1.5">
              {topLines.slice(0, 3).map((line) => {
                const firstUci = line.pv[0];
                return (
                  <div
                    key={line.multipv}
                    className="kyoto-inset flex items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="shrink-0 font-mono text-[11px] font-semibold text-[#7fb069]">
                        {formatLineEval(line)}
                      </span>
                      <span className="truncate font-mono text-[11px] text-[#d6dfd9]">
                        {formatPvLine(fen, line.pv, notationStyle, {
                          maxMoves: notationStyle === 'visual' ? 4 : 5,
                        })}
                      </span>
                    </div>
                    {firstUci && firstUci.length >= 4 && (
                      <button
                        type="button"
                        disabled={sparringReply || is960}
                        onClick={() => handleMove(firstUci.slice(0, 2), firstUci.slice(2, 4), firstUci[4])}
                        title="Play move"
                        aria-label="Play move"
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#212c26] text-[#e8ece6] transition hover:bg-[#7fb069] hover:text-[#111614] disabled:opacity-35 cursor-pointer"
                      >
                        <Play className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {!is960 && (maiaReady || maiaHumanMoves.length > 0) && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#85948b]">
                  <span>Human Replies</span>
                  {maiaReady && (
                    <select
                      value={maiaTargetElo}
                      onChange={(e) => {
                        sfx.play('toggle');
                        setMaiaTargetElo(Number(e.target.value));
                      }}
                      aria-label="Human replies Maia Elo"
                      title="Maia-2 Elo (Lichess scale: ~1500 ≈ ~1250 Chess.com)"
                      className="rounded-full bg-[#18201c] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#d4b483] outline-none ring-1 ring-white/10 transition hover:bg-[#2a3730] focus:ring-[#d4b483]/50 cursor-pointer"
                    >
                      {MAIA_ELO_OPTIONS.map((elo) => (
                        <option key={elo} value={elo} className="bg-[#18201c] text-[#e8ece6]">
                          {elo}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>
              {maiaHumanMoves.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {maiaHumanMoves.map((hm) => (
                    <button
                      key={hm.uci}
                      type="button"
                      disabled={sparringReply || hm.uci.length < 4}
                      onClick={() => handleMove(hm.uci.slice(0, 2), hm.uci.slice(2, 4), hm.uci[4])}
                      className="flex items-center gap-1.5 rounded-full bg-[#18201c] px-3 py-1 font-mono text-[11px] text-[#e8ece6] transition hover:bg-[#2a3730] disabled:opacity-35 cursor-pointer"
                    >
                      <span>{formatUciMove(fen, hm.uci, notationStyle)}</span>
                      <span className="text-[#7fb069]">{Math.round(hm.prob * 100)}%</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeLeak && (
            <div className="kyoto-inset space-y-2 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[#d4b483]">
                  Leak · {activeLeak.visits}× · {activeLeak.scorePct}%
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={
                      analyzing ||
                      Boolean(leakQueuedMsg) ||
                      (leakFixPv.length === 0 && !activeLeak.suggestedPvUci)
                    }
                    onClick={async () => {
                      const pv = leakFixPv.length > 0 ? leakFixPv : activeLeak.suggestedPvUci ?? [];
                      if (pv.length === 0) return;
                      const nodeKey = normalizePositionFen(activeLeak.fen);
                      const now = new Date();
                      let promotedToOpenings = false;

                      try {
                        const manifest = await loadOpeningManifest();
                        const matchEntry = manifest?.repertoires.find(
                          (r) => r.color === activeLeak.userColor
                        );
                        if (matchEntry) {
                          const rep = await loadCompiledRepertoire(matchEntry.file);
                          if (rep && rep.nodes[nodeKey]) {
                            const id = `${rep.id}|${nodeKey}`;
                            const existing = await db.repertoireProgress.get(id);
                            await db.repertoireProgress.put({
                              id,
                              repId: rep.id,
                              nodeKey,
                              card: existing?.card ?? createEmptyCard(now),
                              recentResults: existing?.recentResults ?? [],
                              attempts: existing?.attempts ?? 0,
                              correct: existing?.correct ?? 0,
                              locked: false,
                              due: now.getTime(),
                              stage: 'learning',
                              overrideMoveUci: pv[0],
                              source: existing?.source ?? 'custom_patch',
                            });
                            promotedToOpenings = true;
                          } else if (rep && activeLeak.moveNumber <= 12) {
                            const customId = `custom-${rep.id}`;
                            const existingCust = await db.customRepertoires.get(customId);
                            const patch: CustomRepertoirePatch = {
                              nodeKey,
                              fen: activeLeak.fen,
                              ply: activeLeak.ply,
                              opponentMoveUci: activeLeak.movesUci[activeLeak.movesUci.length - 1] ?? '',
                              replyUci: pv[0],
                              pvUci: pv.slice(0, 6),
                              deltaWinPct: 0,
                              source: 'novelty_promotion',
                              createdAt: now.getTime(),
                            };
                            const nextCust: CustomRepertoireRecord = {
                              id: customId,
                              repId: rep.id,
                              color: rep.color,
                              name: `${rep.name} (Added fixes)`,
                              patches: [
                                ...(existingCust?.patches ?? []).filter((p) => p.nodeKey !== nodeKey),
                                patch,
                              ],
                              updatedAt: now.getTime(),
                            };
                            await db.customRepertoires.put(nextCust);
                            await db.repertoireProgress.put({
                              id: `${rep.id}|${nodeKey}`,
                              repId: rep.id,
                              nodeKey,
                              card: createEmptyCard(now),
                              recentResults: [],
                              attempts: 0,
                              correct: 0,
                              locked: false,
                              due: now.getTime(),
                              stage: 'learning',
                              source: 'custom_patch',
                            });
                            promotedToOpenings = true;
                          }
                        }
                      } catch {
                        // fallback to tactical card below
                      }

                      if (!promotedToOpenings) {
                        const dueMs = now.getTime() + computePostReviewCoolingMs({ failed: true, clean: false });
                        await db.fsrsCards.put({
                          id: `fsrs-${activeLeak.id}`,
                          originMomentId: activeLeak.id,
                          originFen: activeLeak.fen,
                          originPvUci: pv,
                          fingerprint: extractFingerprint(activeLeak.fen, pv),
                          card: { ...createEmptyCard(now), due: new Date(dueMs) },
                          stage: 'ANCHOR',
                          seenCorpusIds: [],
                          due: dueMs,
                          coolingUntil: dueMs,
                          cardKind: 'tactical_transfer',
                        });
                      }

                      sfx.play('solve');
                      setLeakQueuedMsg(promotedToOpenings ? 'In Openings' : 'Queued');
                      await onRefreshData();
                    }}
                    className="flex items-center gap-1 rounded-full bg-[#7fb069] px-3 py-1 text-[11px] font-semibold text-[#111614] hover:brightness-105 disabled:opacity-40 cursor-pointer"
                  >
                    <Layers className="h-3 w-3" />
                    {leakQueuedMsg ?? 'Send to Openings'}
                  </button>
                  <button
                    type="button"
                    aria-label="Close leak"
                    onClick={() => setActiveLeak(null)}
                    className="flex h-6 w-6 items-center justify-center rounded-full text-[#85948b] hover:bg-[#212c26] hover:text-[#e8ece6] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              <div className="text-[#a8b5ac]">
                <span className="font-mono text-[#f08c75]">
                  {formatUciMove(activeLeak.fen, activeLeak.topPlayedMove.uci, notationStyle)}
                </span>
                {leakFixPv.length > 0 && (
                  <>
                    {' → '}
                    <span className="font-mono text-[#9ad082]">
                      {formatPvLine(activeLeak.fen, leakFixPv, notationStyle, {
                        maxMoves: notationStyle === 'visual' ? 4 : 5,
                      })}
                    </span>
                  </>
                )}
              </div>
              {leakFixPv.length > 0 && (
                <InteractiveLinePlayer
                  key={`leak-${activeLeak.id}-${leakFixPv.join(',')}`}
                  baseFen={activeLeak.fen}
                  pvUci={leakFixPv}
                  initialStep={0}
                  label="Best line"
                  tone="good"
                  onStepChange={(step) => {
                    setPreviewLineLabel('Preview');
                    setPreviewStep(step.index === 0 ? null : step);
                  }}
                />
              )}
            </div>
          )}

          {refutationPv.length > 0 && (
            <InteractiveLinePlayer
              key={previewResetKey}
              baseFen={fen}
              pvUci={refutationPv}
              initialStep={0}
              label={currentTurn !== userColor ? 'Punishment' : 'Best defense'}
              tone="danger"
              onStepChange={(step) => {
                setPreviewLineLabel(currentTurn !== userColor ? 'Punishment' : 'Defense');
                setPreviewStep(step.index === 0 ? null : step);
              }}
            />
          )}

          <div className="flex gap-2">
            <input
              type="text"
              value={weaponName}
              onChange={(e) => setWeaponName(e.target.value)}
              placeholder="Opening name..."
              className="kyoto-inset w-full px-3.5 py-2 text-xs text-[#e8ece6] placeholder-[#68756d] focus:outline-none focus:ring-2 focus:ring-[#7fb069]/45"
            />
            <button
              type="button"
              disabled={movesUci.length === 0}
              onClick={handleSaveArsenal}
              title="Save opening"
              className="flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-[#7fb069] px-4 text-xs font-semibold text-[#111614] transition hover:brightness-105 disabled:opacity-30 cursor-pointer"
            >
              <Bookmark className="h-3.5 w-3.5" />
              Save
            </button>
          </div>

          {colorLeaks.length > 0 && (
            <div className="space-y-1 border-t border-white/[0.06] pt-3">
              <div className="mb-1 text-[11px] font-semibold text-[#85948b]">
                Leaks ({userColor === 'w' ? 'White' : 'Black'})
              </div>
              <div className="max-h-36 space-y-1 overflow-y-auto">
                {colorLeaks.map((leak) => {
                  const formattedLeak = formatOpeningLeakLine(leak, notationStyle);
                  return (
                    <button
                      key={leak.id}
                      type="button"
                      onClick={() => {
                        sfx.play('toggle');
                        loadOpeningLeak(leak);
                      }}
                      className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs transition cursor-pointer ${
                        activeLeak?.id === leak.id
                          ? 'bg-[#2a3730] text-[#e8ece6]'
                          : 'bg-[#111614] text-[#d6dfd9] hover:bg-[#212c26]'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1 font-mono text-[11px]">
                        <span className="truncate">{formattedLeak.prefixText}</span>
                        <span className="shrink-0 font-semibold text-[#f08c75]">
                          {formattedLeak.playedMoveText}
                        </span>
                      </span>
                      <span className="ml-2 shrink-0 font-mono text-[11px] text-[#a8b5ac]">
                        {leak.visits}× · {leak.scorePct}%
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {novelties.length > 0 && (
            <div className="space-y-1 border-t border-white/[0.06] pt-3">
              <div className="mb-1 text-[11px] font-semibold text-[#85948b]">
                Saved ({novelties.length})
              </div>
              <div className="max-h-40 space-y-1 overflow-y-auto">
                {novelties.map((n) => (
                  <div
                    key={n.id}
                    className="flex items-center justify-between gap-2 rounded-xl bg-[#111614] px-3 py-1.5 text-xs text-[#e8ece6] transition hover:bg-[#212c26]"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        evalSeqRef.current++;
                        analyzeAbortRef.current?.abort();
                        cancelSparring();
                        const sim = new Chess(n.startFen);
                        for (const u of n.movesUci) {
                          applyUciMove(sim, u);
                        }
                        const finalUci = n.movesUci[n.movesUci.length - 1];
                        setAnalyzing(false);
                        setIs960(n.is960);
                        if (n.userColor) {
                          setUserColor(n.userColor);
                          setBoardOrientation(n.userColor);
                        }
                        setStartFen(n.startFen);
                        setFen(sim.fen());
                        setMovesUci(n.movesUci);
                        setLastMove(
                          finalUci && finalUci.length >= 4
                            ? [finalUci.slice(0, 2) as Key, finalUci.slice(2, 4) as Key]
                            : undefined
                        );
                        setEvalCp(n.evalCp);
                        setVerdict(n.soundnessVerdict);
                        setTelemetry(n.telemetry);
                        setRefutationPv(n.refutationPv ?? []);
                        setPreviewStep(null);
                        setPreviewResetKey((k) => k + 1);
                        setSavedNotice(null);
                        setActiveLeak(null);
                        setLeakQueuedMsg(null);
                      }}
                      className="flex min-w-0 flex-1 items-center justify-between text-left cursor-pointer"
                    >
                      <span className="truncate font-medium">{n.name}</span>
                      <span className="ml-2 shrink-0 font-mono text-[11px] text-[#7fb069]">
                        {n.evalCp >= 0 ? `+${(n.evalCp / 100).toFixed(1)}` : (n.evalCp / 100).toFixed(1)}
                      </span>
                    </button>
                    {n.soundnessVerdict === 'SOUND' && !n.is960 && n.movesUci.length <= 16 && (
                      <button
                        type="button"
                        title="Train this line in Openings SRS"
                        onClick={async () => {
                          try {
                            const manifest = await loadOpeningManifest();
                            const targetColor = n.userColor ?? 'w';
                            const entry = manifest?.repertoires.find((r) => r.color === targetColor);
                            if (!entry) return;
                            const now = Date.now();
                            const sim = new Chess(n.startFen);
                            let lastOpp = '';
                            for (let i = 0; i < n.movesUci.length; i++) {
                              const mv = applyUciMove(sim, n.movesUci[i]);
                              if (!mv) break;
                              if (mv.color !== targetColor) lastOpp = n.movesUci[i];
                            }
                            const nodeKey = normalizePositionFen(sim.fen());
                            const id = `${entry.id}|${nodeKey}`;
                            await db.repertoireProgress.put({
                              id,
                              repId: entry.id,
                              nodeKey,
                              card: createEmptyCard(new Date(now)),
                              recentResults: [],
                              attempts: 0,
                              correct: 0,
                              locked: false,
                              due: now,
                              stage: 'learning',
                              source: 'novelty',
                            });
                            if (lastOpp) {
                              setSavedNotice('Added to Openings SRS');
                            } else {
                              setSavedNotice('Added to Openings SRS');
                            }
                            sfx.play('solve');
                            await onRefreshData();
                          } catch {
                            // ignore
                          }
                        }}
                        className="rounded-full bg-[#7fb069]/18 px-2 py-0.5 text-[10px] font-semibold text-[#9ad082] hover:bg-[#7fb069]/30 cursor-pointer"
                      >
                        Train
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={`Delete ${n.name}`}
                      title="Delete opening"
                      onClick={(e) => handleDeleteArsenal(e, n.id)}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[#85948b] transition hover:bg-[#d96b52]/20 hover:text-[#f08c75] cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
