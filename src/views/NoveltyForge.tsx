import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Bookmark, Dices, Layers, RotateCcw, Swords, Trash2, Undo2, X } from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ChessBoard } from '../components/ChessBoard';
import { InteractiveLinePlayer, type ReplayStep } from '../components/InteractiveLinePlayer';
import { db, updateSkillDna } from '../db/database';
import { queueOpeningLeakToFsrs } from '../engine/fsrsManager';
import { detectOpeningLeaks, type OpeningLeakNode } from '../engine/openingLeaks';
import {
  applyUciMove,
  computeBoardPhysics,
  moveToUci,
  oppositeColor,
  pvUciToSan,
} from '../engine/physics';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';
import { scoreCpForColor, stockfish } from '../engine/stockfish';
import type { Color, GameRecord, MomentRecord, NoveltyRecord, NoveltyTelemetry } from '../types';

interface NoveltyForgeProps {
  novelties: NoveltyRecord[];
  games: GameRecord[];
  moments: MomentRecord[];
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
  pendingLeak,
  onClearPendingLeak,
  onRefreshData,
}) => {
  const [is960, setIs960] = useState(false);
  const [startFen, setStartFen] = useState<string>(new Chess().fen());
  const [fen, setFen] = useState<string>(startFen);
  const [movesUci, setMovesUci] = useState<string[]>([]);
  const [movesSan, setMovesSan] = useState<string[]>([]);
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [sparMode, setSparMode] = useState(false);
  const [userColor, setUserColor] = useState<Color>('w');

  const [verdict, setVerdict] = useState<NoveltyRecord['soundnessVerdict']>('SOUND');
  const [evalCp, setEvalCp] = useState<number>(20);
  const [refutationPv, setRefutationPv] = useState<string[]>([]);
  const [previewStep, setPreviewStep] = useState<ReplayStep | null>(null);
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

  const evalSeqRef = useRef(0);

  useEffect(() => {
    stockfish.setChess960(is960).catch(() => undefined);
  }, [is960]);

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
        depth: 11,
        multiPv: 1,
        movetime: 140,
        is960: freestyle,
      });
      if (seq !== evalSeqRef.current) return [];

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
    const sans: string[] = [];
    for (const u of leak.movesUci) {
      const mv = applyUciMove(sim, u);
      if (mv) sans.push(mv.san);
    }
    const finalUci = leak.movesUci[leak.movesUci.length - 1];
    setIs960(false);
    setSparMode(false);
    setUserColor(leak.userColor);
    setStartFen(freshStart);
    setFen(sim.fen());
    setMovesUci(leak.movesUci);
    setMovesSan(sans);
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
    (async () => {
      setAnalyzing(true);
      try {
        const chess = new Chess(startFen);
        if (chess.turn() !== 'w') return;
        const reply = await stockfish.getBestMove(startFen, 10, is960);
        if (cancelled || !reply) return;
        const replyMv = applyUciMove(chess, reply);
        if (replyMv) {
          playChessMoveSound(replyMv, chess.inCheck());
          setFen(chess.fen());
          setMovesUci([reply]);
          setMovesSan([replyMv.san]);
          setLastMove([reply.slice(0, 2) as Key, reply.slice(2, 4) as Key]);
          await evaluateCurrentPosition(chess.fen(), 'b', startFen, is960);
        }
      } finally {
        if (!cancelled) setAnalyzing(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sparMode, userColor, startFen, movesUci.length]);

  const handleMove = async (from: string, to: string, promotion?: string) => {
    if (analyzing) return;
    const chess = new Chess(fen);
    const mv = chess.move(promotion ? { from, to, promotion } : { from, to });
    if (!mv) return;

    playChessMoveSound(mv, chess.inCheck());
    const uci = moveToUci(mv);
    const nextFen = chess.fen();
    const nextUcis = [...movesUci, uci];
    const nextSans = [...movesSan, mv.san];

    setFen(nextFen);
    setMovesUci(nextUcis);
    setMovesSan(nextSans);
    setLastMove([from as Key, to as Key]);
    setPreviewStep(null);
    setSavedNotice(null);

    if (sparMode && !chess.isGameOver() && chess.turn() !== userColor) {
      setAnalyzing(true);
      try {
        const reply = await stockfish.getBestMove(nextFen, 10, is960);
        const replyMv = reply ? applyUciMove(chess, reply) : null;
        if (reply && replyMv) {
          window.setTimeout(() => playChessMoveSound(replyMv, chess.inCheck()), 90);
          setFen(chess.fen());
          setMovesUci([...nextUcis, reply]);
          setMovesSan([...nextSans, replyMv.san]);
          setLastMove([reply.slice(0, 2) as Key, reply.slice(2, 4) as Key]);
          await evaluateCurrentPosition(chess.fen(), userColor);
          return;
        }
      } finally {
        setAnalyzing(false);
      }
    }

    await evaluateCurrentPosition(nextFen, userColor);
  };

  const handleStepBack = async () => {
    if (movesUci.length === 0 || analyzing) return;
    sfx.play('toggle');
    const stepCount =
      sparMode && movesUci.length >= 2 && new Chess(fen).turn() === userColor ? 2 : 1;
    const nextUcis = movesUci.slice(0, Math.max(0, movesUci.length - stepCount));
    const sim = new Chess(startFen);
    const nextSans: string[] = [];
    for (const u of nextUcis) {
      const mv = applyUciMove(sim, u);
      if (mv) nextSans.push(mv.san);
    }
    const lastUci = nextUcis[nextUcis.length - 1];
    setFen(sim.fen());
    setMovesUci(nextUcis);
    setMovesSan(nextSans);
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

  const resetBoard = (use960: boolean, nextColor: Color = userColor) => {
    evalSeqRef.current++;
    const freshFen = use960 ? generateFreestyleFen() : new Chess().fen();
    setAnalyzing(false);
    setIs960(use960);
    setUserColor(nextColor);
    setStartFen(freshFen);
    setFen(freshFen);
    setMovesUci([]);
    setMovesSan([]);
    setLastMove(undefined);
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
  };

  const handleSaveArsenal = async () => {
    if (movesUci.length === 0) return;
    const rec: NoveltyRecord = {
      id: `nov-${Date.now()}`,
      name: weaponName.trim() || `${is960 ? 'Freestyle ' : ''}${movesSan.slice(0, 4).join(' ')}`,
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
    if (movesUci.length >= 4 && (verdict === 'SOUND' || verdict === 'SHARP_GAMBIT')) {
      await updateSkillDna('prophylaxis', 12, true);
    }
    setWeaponName('');
    setSavedNotice('Saved');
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

  const previewShapes = useMemo<DrawShape[]>(
    () => (previewStep?.nextArrow ? [previewStep.nextArrow] : EMPTY_SHAPES),
    [previewStep?.nextArrow]
  );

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
        </div>

        <div className="flex items-center gap-2">
          <span className={`rounded-sm border px-2.5 py-1 font-mono text-xs font-semibold ${verdictColor}`}>
            {evalCp >= 0 ? `+${(evalCp / 100).toFixed(2)}` : (evalCp / 100).toFixed(2)}
          </span>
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

      {/* Board-First Lab */}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,540px)_1fr]">
        <div className="flex flex-col items-center">
          <ChessBoard
            fen={previewStep ? previewStep.fen : fen}
            orientation={userColor}
            mode={previewStep ? 'viewOnly' : 'play'}
            interactiveColor={sparMode ? userColor : 'both'}
            lastMove={previewStep ? previewStep.lastMove : lastMove}
            shapes={previewShapes}
            onMove={handleMove}
            sizeClass="w-full max-w-[540px]"
          />
          {is960 && (
            <div className="mt-1.5 text-[11px] text-[#8a7a67]">
              Freestyle back-rank · castling off
            </div>
          )}
          {previewStep && (
            <div className="mt-2 flex w-full max-w-[540px] items-center justify-between rounded-sm border border-[#a6342f]/40 bg-[#a6342f]/15 px-3 py-1.5 text-xs text-[#e58982]">
              <span>Previewing punishment (step {previewStep.index})</span>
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
          {movesSan.length > 0 && (
            <div className="mt-2.5 w-full max-w-[540px] truncate font-mono text-xs text-[#9e8f7b]">
              {movesSan.join(' ')}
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
              <div className="text-[11px] text-[#8a7a67]">Tempo</div>
              <div className="mt-0.5 font-mono text-lg font-semibold text-[#f4ead8]">
                {telemetry.tempoEfficiency}%
              </div>
            </div>
            <div className="salon-inset rounded-sm p-3">
              <div className="text-[11px] text-[#8a7a67]">Mobility</div>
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
              <div className="text-[11px] text-[#8a7a67]">Danger</div>
              <div className="mt-0.5 font-mono text-lg font-semibold text-[#e58982]">
                {telemetry.kingRingRisk}%
              </div>
            </div>
          </div>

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
                <span className="font-mono text-[#e58982]">{activeLeak.topPlayedMove.san}</span>
                {leakFixPv.length > 0 && (
                  <>
                    {' · '}Best line:{' '}
                    <span className="font-mono text-[#88c29d]">
                      {pvUciToSan(activeLeak.fen, leakFixPv)}
                    </span>
                  </>
                )}
              </div>
            </div>
          )}

          {refutationPv.length > 0 && (
            <InteractiveLinePlayer
              key={previewResetKey}
              baseFen={fen}
              pvUci={refutationPv}
              initialStep={0}
              label="How they punish you — step live"
              tone="danger"
              onStepChange={(step) => setPreviewStep(step.index === 0 ? null : step)}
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
              title="Save to Arsenal"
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
                {colorLeaks.map((leak) => (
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
                    <span className="truncate font-mono text-[11px]">
                      {leak.lineSan ? `${leak.lineSan} ` : `${leak.moveNumber}. `}
                      <span className="text-[#e58982]">{leak.topPlayedMove.san}</span>
                    </span>
                    <span className="ml-2 shrink-0 font-mono text-[11px] text-[#dfbe7a]">
                      {leak.visits}x · {leak.scorePct}%
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {novelties.length > 0 && (
            <div className="space-y-1.5 border-t border-[#c8a15a]/12 pt-3">
              <div className="text-[11px] font-medium text-[#8a7a67]">
                Arsenal ({novelties.length})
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
                        const loadedSan: string[] = [];
                        for (const u of n.movesUci) {
                          const mv = applyUciMove(sim, u);
                          loadedSan.push(mv ? mv.san : u);
                        }
                        const finalUci = n.movesUci[n.movesUci.length - 1];
                        setAnalyzing(false);
                        setIs960(n.is960);
                        if (n.userColor) setUserColor(n.userColor);
                        setStartFen(n.startFen);
                        setFen(sim.fen());
                        setMovesUci(n.movesUci);
                        setMovesSan(loadedSan);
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
