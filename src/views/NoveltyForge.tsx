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
import { ChessBoard } from '../components/ChessBoard';
import { InteractiveLinePlayer, type ReplayStep } from '../components/InteractiveLinePlayer';
import { db, updateSkillDna } from '../db/database';
import { queueOpeningLeakToFsrs } from '../engine/fsrsManager';
import { normalizeEloForMaia } from '../engine/maiaAdapter';
import { maiaEngine } from '../engine/maiaEngine';
import {
  formatMoveSequence,
  formatOpeningLeakLine,
  formatPvLine,
  formatUciMove,
  useNotationStyle,
} from '../engine/notation';
import { detectOpeningLeaks, type OpeningLeakNode } from '../engine/openingLeaks';
import {
  applyUciMove,
  computeBoardPhysics,
  createChessFromPgnStart,
  moveToUci,
  oppositeColor,
} from '../engine/physics';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';
import { scoreCpForColor, stockfish, type EngineLine } from '../engine/stockfish';
import type { Color, GameRecord, MomentRecord, NoveltyRecord, NoveltyTelemetry } from '../types';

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
  const [weaponName, setWeaponName] = useState('');
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [activeLeak, setActiveLeak] = useState<OpeningLeakNode | null>(null);
  const [leakFixPv, setLeakFixPv] = useState<string[]>([]);
  const [leakQueuedMsg, setLeakQueuedMsg] = useState<string | null>(null);
  const [showImportBox, setShowImportBox] = useState(false);
  const [importInput, setImportInput] = useState('');
  const [importError, setImportError] = useState<string | null>(null);

  const evalSeqRef = useRef(0);

  useEffect(() => {
    stockfish.setChess960(is960).catch(() => undefined);
  }, [is960]);

  useEffect(() => {
    return () => {
      stockfish.setChess960(false).catch(() => undefined);
    };
  }, []);

  const evaluateCurrentPosition = async (
    currentFen: string,
    targetColor: Color = userColor,
    baseStartFen: string = startFen,
    freestyle: boolean = is960
  ) => {
    const seq = ++evalSeqRef.current;
    setAnalyzing(true);
    try {
      const turn = new Chess(currentFen).turn() as Color;
      const res = await stockfish.analyze(currentFen, {
        depth: 12,
        multiPv: 3,
        movetime: 260,
        is960: freestyle,
      });
      if (seq !== evalSeqRef.current) return [];

      setTopLines(res.lines);
      const top = res.lines[0];
      const cpUser = top ? scoreCpForColor(top, turn, targetColor) : 0;
      setEvalCp(cpUser);

      const nextVerdict: NoveltyRecord['soundnessVerdict'] =
        cpUser >= -65 ? 'SOUND' : cpUser >= -160 ? 'SHARP_GAMBIT' : 'BUSTED';
      setVerdict(nextVerdict);
      setRefutationPv(nextVerdict === 'BUSTED' ? (top?.pv.slice(0, 5) ?? []) : []);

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

      // King danger from opponent pressure on user's king ring + user hanging material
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
      return top?.pv.slice(0, 5) ?? [];
    } finally {
      if (seq === evalSeqRef.current) {
        setAnalyzing(false);
      }
    }
  };

  const loadOpeningLeak = async (leak: OpeningLeakNode) => {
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

  useEffect(() => {
    if (!sparMode || userColor !== 'b' || movesUci.length > 0 || analyzing) return;
    let cancelled = false;
    const seqAtStart = evalSeqRef.current;
    (async () => {
      setAnalyzing(true);
      try {
        const chess = new Chess(startFen);
        if (chess.turn() !== 'w') return;
        let reply: string | null = null;
        if (!is960 && sparEngine === 'maia' && maiaEngine.isReady()) {
          reply = await maiaEngine.pickHumanMove(startFen, normalizeEloForMaia(userElo, eloSource));
        }
        if (!reply) {
          reply = await stockfish.getBestMove(startFen, 10, is960);
        }
        if (cancelled || seqAtStart !== evalSeqRef.current || !reply) return;
        const replyMv = applyUciMove(chess, reply);
        if (replyMv) {
          playChessMoveSound(replyMv, chess.inCheck());
          setFen(chess.fen());
          setMovesUci([reply]);
          setLastMove([reply.slice(0, 2) as Key, reply.slice(2, 4) as Key]);
          await evaluateCurrentPosition(chess.fen(), 'b', startFen, is960);
        }
      } finally {
        if (!cancelled && seqAtStart === evalSeqRef.current) setAnalyzing(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sparMode, userColor, startFen, movesUci.length]);

  const handleMove = async (from: string, to: string, promotion?: string) => {
    if (analyzing) {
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

    playChessMoveSound(mv, chess.inCheck());
    const uci = moveToUci(mv);
    const nextFen = chess.fen();
    const nextUcis = [...movesUci, uci];

    setFen(nextFen);
    setMovesUci(nextUcis);
    setLastMove([from as Key, to as Key]);
    setPreviewStep(null);
    setSavedNotice(null);

    if (sparMode && !chess.isGameOver() && chess.turn() !== userColor) {
      const seqAtStart = evalSeqRef.current;
      setAnalyzing(true);
      try {
        let reply: string | null = null;
        if (!is960 && sparEngine === 'maia' && maiaEngine.isReady()) {
          reply = await maiaEngine.pickHumanMove(nextFen, normalizeEloForMaia(userElo, eloSource));
        }
        if (!reply) {
          reply = await stockfish.getBestMove(nextFen, 10, is960);
        }
        if (seqAtStart !== evalSeqRef.current) return;
        const replyMv = reply ? applyUciMove(chess, reply) : null;
        if (reply && replyMv) {
          window.setTimeout(() => playChessMoveSound(replyMv, chess.inCheck()), 90);
          setFen(chess.fen());
          setMovesUci([...nextUcis, reply]);
          setLastMove([reply.slice(0, 2) as Key, reply.slice(2, 4) as Key]);
          await evaluateCurrentPosition(chess.fen(), userColor);
          return;
        }
      } finally {
        if (seqAtStart === evalSeqRef.current) setAnalyzing(false);
      }
    }

    await evaluateCurrentPosition(nextFen, userColor);
  };

  const jumpToPly = async (plyCount: number) => {
    if (analyzing) return;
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
      await evaluateCurrentPosition(sim.fen(), userColor);
    }
  };

  const handleStepBack = async () => {
    if (movesUci.length === 0 || analyzing) return;
    const stepCount =
      sparMode && movesUci.length >= 2 && new Chess(fen).turn() === userColor ? 2 : 1;
    await jumpToPly(Math.max(0, movesUci.length - stepCount));
  };

  const resetBoard = (use960: boolean, nextColor: Color = userColor) => {
    evalSeqRef.current++;
    const freshFen = use960 ? generateFreestyleFen() : new Chess().fen();
    setAnalyzing(false);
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
      ? 'border-[#4c8662]/45 bg-[#4c8662]/15 text-[#88c29d]'
      : verdict === 'SHARP_GAMBIT'
        ? 'border-[#c8a15a]/45 bg-[#c8a15a]/15 text-[#dfbe7a]'
        : 'border-[#a6342f]/45 bg-[#a6342f]/15 text-[#e58982]';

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
      {/* Salon Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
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
            className="flex items-center gap-2 rounded-sm border border-[#c8a15a]/22 bg-[#1b1511] px-3 py-1.5 text-xs font-medium text-[#eae0ce] transition hover:border-[#c8a15a]/50 cursor-pointer"
          >
            <span
              className={`h-2.5 w-2.5 rounded-full ring-1 ring-[#c8a15a]/50 ${
                userColor === 'w' ? 'bg-[#f4ead8]' : 'bg-[#2a2018]'
              }`}
            />
            {userColor === 'w' ? 'White' : 'Black'}
          </button>

          <div className="inline-flex rounded-sm border border-[#c8a15a]/18 bg-[#120e0b]/70 p-0.5">
            <button
              type="button"
              onClick={() => {
                if (!is960) return;
                sfx.play('toggle');
                resetBoard(false);
              }}
              className={`rounded-xs px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
                !is960 ? 'bg-[#2a2018] text-[#f4ead8]' : 'text-[#8c7b67] hover:text-[#dfd2bc]'
              }`}
            >
              Standard
            </button>
            <button
              type="button"
              onClick={() => {
                sfx.play('toggle');
                resetBoard(true);
              }}
              className={`flex items-center gap-1 rounded-xs px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
                is960 ? 'bg-[#c8a15a]/20 text-[#dfbe7a]' : 'text-[#8c7b67] hover:text-[#dfd2bc]'
              }`}
            >
              <Dices className="h-3 w-3" />
              Freestyle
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
              className="rounded-sm border border-[#c8a15a]/25 bg-[#1b1511] px-2.5 py-1.5 text-xs text-[#dfbe7a] hover:border-[#c8a15a]/55 cursor-pointer"
            >
              Shuffle
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              sfx.play('toggle');
              setSparMode((s) => !s);
            }}
            className={`flex items-center gap-1.5 rounded-sm border px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
              sparMode
                ? 'border-[#a6342f]/55 bg-[#a6342f]/20 text-[#e58982]'
                : 'border-[#c8a15a]/18 bg-[#1b1511] text-[#9e8f7b] hover:text-[#f4ead8]'
            }`}
          >
            <Swords className="h-3.5 w-3.5" />
            vs Engine
          </button>

          {sparMode && maiaReady && !is960 && (
            <div className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#120e0b] p-0.5 text-[10px]">
              <button
                type="button"
                onClick={() => {
                  if (sparEngine !== 'stockfish') sfx.play('toggle');
                  setSparEngine('stockfish');
                }}
                className={`rounded-xs px-2 py-1 font-medium transition cursor-pointer ${
                  sparEngine === 'stockfish' ? 'bg-[#2a2018] text-[#dfbe7a]' : 'text-[#8a7a67] hover:text-[#dfd2bc]'
                }`}
              >
                Stockfish
              </button>
              <button
                type="button"
                onClick={() => {
                  if (sparEngine !== 'maia') sfx.play('toggle');
                  setSparEngine('maia');
                }}
                className={`rounded-xs px-2 py-1 font-medium transition cursor-pointer ${
                  sparEngine === 'maia' ? 'bg-[#2a2018] text-[#88c29d]' : 'text-[#8a7a67] hover:text-[#dfd2bc]'
                }`}
              >
                Human (Maia)
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => {
              sfx.play('toggle');
              setShowImportBox((s) => !s);
              setImportError(null);
            }}
            title="Paste FEN or PGN"
            className={`flex items-center gap-1 rounded-sm border px-2.5 py-1.5 text-xs font-medium transition cursor-pointer ${
              showImportBox
                ? 'border-[#c8a15a]/45 bg-[#c8a15a]/15 text-[#dfbe7a]'
                : 'border-[#c8a15a]/18 bg-[#1b1511] text-[#9e8f7b] hover:text-[#f4ead8]'
            }`}
          >
            <FileText className="h-3.5 w-3.5" />
            FEN/PGN
          </button>
        </div>

        <div className="flex items-center gap-2">
          <span className={`rounded-sm border px-2.5 py-1 font-mono text-xs font-semibold ${verdictColor}`}>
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
            className="flex h-8 w-8 items-center justify-center rounded-sm border border-[#c8a15a]/20 bg-[#1b1511] text-[#9e8f7b] hover:border-[#c8a15a]/45 hover:text-[#f4ead8] cursor-pointer"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={movesUci.length === 0 || analyzing}
            onClick={handleStepBack}
            title="Undo move"
            aria-label="Undo move"
            className="flex h-8 w-8 items-center justify-center rounded-sm border border-[#c8a15a]/20 bg-[#1b1511] text-[#9e8f7b] hover:border-[#c8a15a]/45 hover:text-[#f4ead8] disabled:opacity-35 cursor-pointer"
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
            className="flex h-8 w-8 items-center justify-center rounded-sm border border-[#c8a15a]/20 bg-[#1b1511] text-[#9e8f7b] hover:border-[#c8a15a]/45 hover:text-[#f4ead8] cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {showImportBox && (
        <div className="salon-card space-y-2 rounded-sm p-3 text-xs">
          <div className="flex gap-2">
            <input
              type="text"
              value={importInput}
              onChange={(e) => setImportInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleLoadFenOrPgn();
              }}
              placeholder="Paste FEN or PGN moves..."
              className="salon-inset w-full rounded-sm px-3 py-1.5 font-mono text-xs text-[#eae0ce] placeholder-[#6e6050] focus:border-[#c8a15a]/50 focus:outline-none"
            />
            <button
              type="button"
              onClick={handleLoadFenOrPgn}
              className="shrink-0 rounded-sm bg-[#c8a15a] px-3 py-1.5 font-semibold text-[#140f0b] hover:bg-[#d9b672] cursor-pointer"
            >
              Load
            </button>
          </div>
          {importError && <div className="text-[#e58982]">{importError}</div>}
        </div>
      )}

      {/* Board-First Lab */}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
        <div className="flex flex-col items-center">
          <ChessBoard
            fen={previewStep ? previewStep.fen : fen}
            orientation={boardOrientation}
            mode={previewStep || analyzing ? 'viewOnly' : 'play'}
            interactiveColor={sparMode ? userColor : 'both'}
            lastMove={previewStep ? previewStep.lastMove : lastMove}
            shapes={previewShapes}
            onMove={handleMove}
            boardSyncKey={snapVersion}
            sizeClass="w-full max-w-[540px]"
          />
          {is960 && (
            <div className="mt-1.5 text-[11px] text-[#8a7a67]">
              Freestyle setup · castling off
            </div>
          )}
          {previewStep && (
            <div className="mt-2 flex w-full max-w-[540px] items-center justify-between rounded-sm border border-[#a6342f]/40 bg-[#a6342f]/15 px-3 py-1.5 text-xs text-[#e58982]">
              <span>
                {previewLineLabel} (step {previewStep.index})
              </span>
              <button
                type="button"
                onClick={() => {
                  sfx.play('toggle');
                  setPreviewStep(null);
                  setPreviewResetKey((k) => k + 1);
                }}
                className="font-semibold text-[#f4ead8] underline decoration-[#c8a15a]/50 hover:text-[#dfbe7a] cursor-pointer"
              >
                Back to live board
              </button>
            </div>
          )}
          {displayMoves.length > 0 && (
            <div className="mt-2.5 flex w-full max-w-[540px] flex-wrap gap-1 font-mono text-xs text-[#9e8f7b]">
              {displayMoves.map((mv, idx) => (
                <button
                  key={mv.ply}
                  type="button"
                  disabled={analyzing}
                  onClick={() => jumpToPly(idx + 1)}
                  title={`Jump to step ${idx + 1}`}
                  className="whitespace-nowrap rounded-xs px-1.5 py-0.5 hover:bg-[#241c16] hover:text-[#f4ead8] cursor-pointer"
                >
                  {mv.prefix && <span className="mr-1 text-[#756756]">{mv.prefix}</span>}
                  {mv.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="salon-card space-y-4 rounded-sm p-5">
          <div className="flex items-baseline justify-between border-b border-[#c8a15a]/12 pb-2.5">
            <span className="font-serif text-lg font-medium text-[#f4ead8]">
              {analyzing ? 'Checking...' : verdictLabel}
            </span>
            {savedNotice && <span className="text-xs text-[#88c29d]">{savedNotice}</span>}
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="salon-inset rounded-sm p-3">
              <div className="text-[11px] text-[#8a7a67]">Speed</div>
              <div className="mt-0.5 font-mono text-lg font-semibold text-[#f4ead8]">
                {movesUci.length === 0 ? '—' : `${telemetry.tempoEfficiency}%`}
              </div>
            </div>
            <div className="salon-inset rounded-sm p-3">
              <div className="text-[11px] text-[#8a7a67]">Activity</div>
              <div className="mt-0.5 font-mono text-lg font-semibold text-[#88c29d]">
                {telemetry.mobilityDelta >= 0 ? `+${telemetry.mobilityDelta}` : telemetry.mobilityDelta}
              </div>
            </div>
            <div className="salon-inset rounded-sm p-3">
              <div className="text-[11px] text-[#8a7a67]">Center</div>
              <div className="mt-0.5 font-mono text-lg font-semibold text-[#dfbe7a]">
                {telemetry.centerControl}/8
              </div>
            </div>
            <div className="salon-inset rounded-sm p-3">
              <div className="text-[11px] text-[#8a7a67]">King Danger</div>
              <div className="mt-0.5 font-mono text-lg font-semibold text-[#e58982]">
                {telemetry.kingRingRisk}%
              </div>
            </div>
          </div>

          {topLines.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[#8a7a67]">Best Engine Moves</div>
              <div className="space-y-1">
                {topLines.slice(0, 3).map((line) => {
                  const firstUci = line.pv[0];
                  return (
                    <div
                      key={line.multipv}
                      className="flex items-center justify-between gap-2 rounded-xs border border-[#c8a15a]/12 bg-[#140f0b]/60 px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="shrink-0 rounded-xs border border-[#c8a15a]/25 bg-[#1b1511] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#dfbe7a]">
                          {formatLineEval(line)}
                        </span>
                        <span className="truncate font-mono text-[11px] text-[#d4c4ac]">
                          {formatPvLine(fen, line.pv, notationStyle, {
                            maxMoves: notationStyle === 'visual' ? 4 : 5,
                          })}
                        </span>
                      </div>
                      {firstUci && firstUci.length >= 4 && (
                        <button
                          type="button"
                          disabled={analyzing || is960}
                          onClick={() => handleMove(firstUci.slice(0, 2), firstUci.slice(2, 4), firstUci[4])}
                          title="Play first move on board"
                          className="flex shrink-0 items-center gap-1 rounded-xs border border-[#c8a15a]/25 bg-[#1b1511] px-2 py-0.5 text-[10px] font-medium text-[#dfbe7a] hover:border-[#c8a15a] disabled:opacity-35 cursor-pointer"
                        >
                          <Play className="h-2.5 w-2.5" />
                          Play
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {activeLeak && (
            <div className="space-y-2 rounded-sm border border-[#c8a15a]/30 bg-[#140f0b]/75 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[#dfbe7a]">
                  Opening Leak · {activeLeak.visits}x · {activeLeak.scorePct}% score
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
                      await queueOpeningLeakToFsrs(activeLeak, pv);
                      sfx.play('solve');
                      setLeakQueuedMsg('Queued to Repeat');
                      await onRefreshData();
                    }}
                    className="flex items-center gap-1 rounded-xs bg-[#c8a15a] px-2.5 py-1 text-[11px] font-semibold text-[#140f0b] hover:bg-[#d9b672] disabled:opacity-40 cursor-pointer"
                  >
                    <Layers className="h-3 w-3" />
                    {leakQueuedMsg ?? 'Drill in Repeat'}
                  </button>
                  <button
                    type="button"
                    aria-label="Close leak banner"
                    onClick={() => setActiveLeak(null)}
                    className="rounded-xs p-0.5 text-[#8a7a67] hover:text-[#f4ead8] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              <div className="text-[#9e8f7b]">
                You played{' '}
                <span className="font-mono text-[#e58982]">
                  {formatUciMove(activeLeak.fen, activeLeak.topPlayedMove.uci, notationStyle)}
                </span>
                {leakFixPv.length > 0 && (
                  <>
                    {' · '}Best line:{' '}
                    <span className="font-mono text-[#88c29d]">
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
                  label="Best continuation — step live"
                  tone="good"
                  onStepChange={(step) => {
                    setPreviewLineLabel('Previewing best line');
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
              label={
                currentTurn !== userColor
                  ? 'How they punish you — step live'
                  : 'Best defense — step live'
              }
              tone="danger"
              onStepChange={(step) => {
                setPreviewLineLabel(
                  currentTurn !== userColor ? 'Previewing punishment' : 'Previewing best defense'
                );
                setPreviewStep(step.index === 0 ? null : step);
              }}
            />
          )}

          <div className="flex gap-2">
            <input
              type="text"
              value={weaponName}
              onChange={(e) => setWeaponName(e.target.value)}
              placeholder="Name this opening..."
              className="salon-inset w-full rounded-sm px-3 py-2 text-xs text-[#f4ead8] placeholder-[#6e6050] focus:border-[#c8a15a]/50 focus:outline-none"
            />
            <button
              type="button"
              disabled={movesUci.length === 0}
              onClick={handleSaveArsenal}
              title="Save Opening"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm bg-[#c8a15a] text-[#140f0b] transition hover:bg-[#d9b672] disabled:opacity-30 cursor-pointer"
            >
              <Bookmark className="h-4 w-4" />
            </button>
          </div>

          {colorLeaks.length > 0 && (
            <div className="space-y-1.5 border-t border-[#c8a15a]/12 pt-3">
              <div className="text-[11px] font-medium text-[#8a7a67]">
                Opening Leaks ({userColor === 'w' ? 'White' : 'Black'})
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
                      className={`flex w-full items-center justify-between rounded-xs px-2.5 py-2 text-left text-xs transition cursor-pointer ${
                        activeLeak?.id === leak.id
                          ? 'bg-[#2a2018] text-[#f4ead8]'
                          : 'text-[#d4c4ac] hover:bg-[#241c16]'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1 font-mono text-[11px]">
                        <span className="truncate">{formattedLeak.prefixText}</span>
                        <span className="shrink-0 text-[#e58982]">
                          {formattedLeak.playedMoveText}
                        </span>
                      </span>
                      <span className="ml-2 shrink-0 font-mono text-[11px] text-[#dfbe7a]">
                        {leak.visits}x · {leak.scorePct}%
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {novelties.length > 0 && (
            <div className="space-y-1.5 border-t border-[#c8a15a]/12 pt-3">
              <div className="text-[11px] font-medium text-[#8a7a67]">
                Saved Openings ({novelties.length})
              </div>
              <div className="max-h-40 space-y-1 overflow-y-auto">
                {novelties.map((n) => (
                  <div
                    key={n.id}
                    className="flex items-center justify-between gap-2 rounded-xs px-2.5 py-1.5 text-xs text-[#d4c4ac] transition hover:bg-[#241c16]"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        evalSeqRef.current++;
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
                      <span className="truncate">{n.name}</span>
                      <span className="ml-2 shrink-0 font-mono text-[11px] text-[#dfbe7a]">
                        {n.evalCp >= 0 ? `+${(n.evalCp / 100).toFixed(1)}` : (n.evalCp / 100).toFixed(1)}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${n.name}`}
                      title="Delete opening"
                      onClick={(e) => handleDeleteArsenal(e, n.id)}
                      className="shrink-0 rounded-xs p-1 text-[#756756] transition hover:text-[#e58982] cursor-pointer"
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
