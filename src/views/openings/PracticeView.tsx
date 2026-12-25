import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { ArrowRight, CheckCircle2, ChevronDown, Lightbulb, Settings2 } from 'lucide-react';
import { ChessBoard } from '../../components/ChessBoard';
import { incrementSessionsCompleted } from '../../db/database';
import { recordPillarEvidence } from '../../engine/learnerModel';
import {
  formatMoveSequence,
  formatUciMove,
  useNotationStyle,
} from '../../engine/notation';
import {
  applySrsAttempt,
  createSrsSessionState,
  isNodeSeen,
  pickNextSrsCard,
  RETEST_GAP_CARDS,
  RETEST_MIN_TIME_MS,
  type GameLeakInfo,
  type NextSrsCard,
  type SrsCardReason,
} from '../../engine/openingSrs';
import {
  gradeOpeningMove,
  pickMistakeDeviation,
  reconstructPathToNode,
  TAG_LABELS,
  type DecodedResponseCard,
} from '../../engine/openingTrainer';
import { applyUciMove, moveToUci } from '../../engine/physics';
import { playChessMoveSound, sfx } from '../../engine/soundHaptics';
import {
  loadPersistedRetestState,
  savePersistedRetestState,
} from '../../engine/srsCore';
import type {
  Color,
  CompiledRepertoire,
  OpeningBandId,
  RepertoireOpponentNode,
  RepertoirePlayerNode,
  RepertoireProgressRecord,
} from '../../types';
import {
  parseBlueprintShapes,
  ToggleRow,
  type PracticeOptions,
} from './openingsUi';

interface PracticeViewProps {
  rep: CompiledRepertoire;
  band: OpeningBandId;
  progressMap: Map<string, RepertoireProgressRecord>;
  paceMs: number;
  gameLeakMap: Map<string, GameLeakInfo>;
  options: PracticeOptions;
  onChangeOptions: (next: PracticeOptions) => void;
  onSaveProgress: (record: RepertoireProgressRecord) => Promise<void>;
  onOverrideMove: (nodeKey: string, uci: string) => Promise<void>;
  focusNodeKey?: string | null;
  onClearFocus?: () => void;
}

type Phase = 'replaying' | 'opponent-thinking' | 'your-move' | 'blunder-punish' | 'line-pause';
type PauseReason = 'switch' | 'punished_blunder' | 'custom_override';

interface ActiveCard {
  nodeKey: string;
  guided: boolean;
  reason: SrsCardReason;
  contextMode?: 'path' | 'cold' | 'curveball';
  leakInfo?: GameLeakInfo;
  allCaughtUp?: boolean;
}

interface LineMove {
  ply: number;
  uci: string;
  san: string;
  color: Color;
  moveNumber: number;
}

interface RunStats {
  moves: number;
  rightFirstTry: number;
  totalUnguidedMs: number;
  unguidedCount: number;
  learnedCount: number;
  missed: Array<{ moveNumber: number; expected: string; played: string }>;
}

interface FeedbackState {
  tone: 'good' | 'warn' | 'bad';
  title: string;
  detail?: string;
  altUci?: string;
}

interface SchedulePill {
  tone: 'good' | 'warn' | 'bad' | 'info';
  text: string;
}

const EMPTY_RUN_STATS: RunStats = {
  moves: 0,
  rightFirstTry: 0,
  totalUnguidedMs: 0,
  unguidedCount: 0,
  learnedCount: 0,
  missed: [],
};

const REPLAY_STEP_MS = 140;
const OPP_REPLY_DELAY_MS = 450;

export const PracticeView: React.FC<PracticeViewProps> = ({
  rep,
  band,
  progressMap,
  paceMs,
  gameLeakMap,
  options,
  onChangeOptions,
  onSaveProgress,
  onOverrideMove,
  focusNodeKey = null,
  onClearFocus,
}) => {
  const notationStyle = useNotationStyle();

  const [phase, setPhase] = useState<Phase>('your-move');
  const [pauseReason, setPauseReason] = useState<PauseReason>('switch');
  const [boardFen, setBoardFen] = useState<string>(rep.nodes[rep.root]?.fen ?? new Chess().fen());
  const [lastMove, setLastMove] = useState<[Key, Key] | undefined>(undefined);
  const [snapVersion, setSnapVersion] = useState(0);
  const [activeCard, setActiveCard] = useState<ActiveCard | null>(null);
  const [pendingNextCard, setPendingNextCard] = useState<Extract<NextSrsCard, { kind: 'switch' }> | null>(null);
  const [lineMoves, setLineMoves] = useState<LineMove[]>([]);
  const [nodeStartTime, setNodeStartTime] = useState<number>(Date.now());
  const [activeBlunder, setActiveBlunder] = useState<{
    uci: string;
    decoded: DecodedResponseCard;
  } | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const [schedulePill, setSchedulePill] = useState<SchedulePill | null>(null);
  const [hintShown, setHintShown] = useState(false);
  const [missedCurrentCard, setMissedCurrentCard] = useState(false);
  const [runStats, setRunStats] = useState<RunStats>(EMPTY_RUN_STATS);
  const [optionsOpen, setOptionsOpen] = useState(false);

  const timerRef = useRef<number | null>(null);
  const lineGenRef = useRef(0);
  const sessionRef = useRef(createSrsSessionState());
  const blunderTriggeredInRunRef = useRef(false);
  const unguidedReviewsCompletedRef = useRef(0);

  // Refs avoid resetting the active session when progress updates mid-line
  const progressMapRef = useRef(progressMap);
  progressMapRef.current = progressMap;
  const bandRef = useRef(band);
  bandRef.current = band;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const repRef = useRef(rep);
  repRef.current = rep;
  const paceMsRef = useRef(paceMs);
  paceMsRef.current = paceMs;
  const gameLeakMapRef = useRef(gameLeakMap);
  gameLeakMapRef.current = gameLeakMap;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      lineGenRef.current++;
      clearTimer();
    };
  }, [clearTimer]);

  const loadSwitchCard = useCallback(
    (card: Extract<NextSrsCard, { kind: 'switch' }>, keepSchedulePill = false) => {
      clearTimer();
      const gen = ++lineGenRef.current;
      const r = repRef.current;
      const targetNode = r.nodes[card.nextNodeKey];
      if (!targetNode || targetNode.kind !== 'player') return;

      blunderTriggeredInRunRef.current = false;
      setRunStats(EMPTY_RUN_STATS);
      setActiveBlunder(null);
      setPendingNextCard(null);
      setFeedback(null);
      if (!keepSchedulePill) setSchedulePill(null);
      setHintShown(false);
      setMissedCurrentCard(false);
      setPauseReason('switch');

      const rootFen = r.nodes[r.root]?.fen ?? new Chess().fen();

      if (card.pathUci.length === 0 || card.contextMode === 'cold') {
        setBoardFen(targetNode.fen || rootFen);
        setLastMove(undefined);
        setLineMoves([]);
        setActiveCard({
          nodeKey: card.nextNodeKey,
          guided: card.guided,
          reason: card.reason,
          contextMode: card.contextMode,
          leakInfo: card.leakInfo,
          allCaughtUp: card.allCaughtUp,
        });
        setNodeStartTime(Date.now());
        setPhase('your-move');
        return;
      }

      // Smooth lead-in replay so the user sees how the position was reached
      setPhase('replaying');
      setActiveCard({
        nodeKey: card.nextNodeKey,
        guided: card.guided,
        reason: card.reason,
        contextMode: card.contextMode,
        leakInfo: card.leakInfo,
        allCaughtUp: card.allCaughtUp,
      });
      setBoardFen(rootFen);
      setLastMove(undefined);
      setLineMoves([]);

      let sim: Chess;
      try {
        sim = new Chess(rootFen);
      } catch {
        sim = new Chess();
      }
      const playedSoFar: LineMove[] = [];
      let idx = 0;

      const step = () => {
        if (lineGenRef.current !== gen) return;
        if (idx >= card.pathUci.length) {
          timerRef.current = null;
          setBoardFen(targetNode.fen || sim.fen());
          setNodeStartTime(Date.now());
          setPhase('your-move');
          return;
        }
        const uci = card.pathUci[idx];
        const isLast = idx === card.pathUci.length - 1;
        idx++;
        const moveNumber = sim.moveNumber();
        const mv = applyUciMove(sim, uci);
        if (mv) {
          playedSoFar.push({
            ply: playedSoFar.length + 1,
            uci,
            san: mv.san,
            color: mv.color,
            moveNumber,
          });
          setLineMoves([...playedSoFar]);
          setBoardFen(sim.fen());
          setLastMove([mv.from as Key, mv.to as Key]);
          if (isLast) playChessMoveSound(mv, sim.inCheck());
        }
        timerRef.current = window.setTimeout(step, isLast ? 200 : REPLAY_STEP_MS);
      };

      step();
    },
    [clearTimer]
  );

  const computeSwitchFallback = useCallback(
    (progMap: Map<string, RepertoireProgressRecord>): Extract<NextSrsCard, { kind: 'switch' }> | null => {
      const nxt = pickNextSrsCard({
        rep: repRef.current,
        band: bandRef.current,
        progressMap: progMap,
        session: sessionRef.current,
        paceMs: paceMsRef.current,
        gameLeakMap: gameLeakMapRef.current,
        currentNodeKey: null,
        now: Date.now(),
      });
      if (!nxt) return null;
      if (nxt.kind === 'switch') return nxt;
      return {
        kind: 'switch',
        nextNodeKey: nxt.nextNodeKey,
        pathUci: reconstructPathToNode(repRef.current, nxt.nextNodeKey, bandRef.current),
        guided: nxt.guided,
        reason: nxt.reason,
        leakInfo: nxt.leakInfo,
      };
    },
    []
  );

  // Hydrate persisted retest queue when repertoire changes (survives tab switches)
  useEffect(() => {
    let cancelled = false;
    const fresh = createSrsSessionState();
    sessionRef.current = fresh;
    void loadPersistedRetestState(rep.id).then((persisted) => {
      if (cancelled) return;
      fresh.cardsDone = persisted.cardsDone;
      for (const e of persisted.entries) {
        if (rep.nodes[e.nodeKey]?.kind === 'player') {
          fresh.retestQueue.set(e.nodeKey, {
            readyAt: e.readyAt,
            readyAfterMs: e.readyAfterMs,
            wasMiss: e.wasMiss,
          });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [rep.id]);

  // Start first card on mount, repertoire switch, or focused node jump
  useEffect(() => {
    const r = repRef.current;
    if (focusNodeKey && r.nodes[focusNodeKey]?.kind === 'player') {
      const rec = progressMapRef.current.get(`${r.id}|${focusNodeKey}`);
      loadSwitchCard({
        kind: 'switch',
        nextNodeKey: focusNodeKey,
        pathUci: reconstructPathToNode(r, focusNodeKey, bandRef.current),
        guided: !isNodeSeen(rec),
        reason: 'trouble',
      });
      return;
    }

    const first = computeSwitchFallback(progressMapRef.current);
    if (first) {
      loadSwitchCard(first);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rep.id, focusNodeKey]);

  const handleNext = useCallback(() => {
    sfx.play('toggle');
    onClearFocus?.();
    const target = pendingNextCard ?? computeSwitchFallback(progressMapRef.current);
    if (target) {
      loadSwitchCard(target);
    }
  }, [onClearFocus, pendingNextCard, computeSwitchFallback, loadSwitchCard]);

  // Enter / Space shortcut when paused between lines
  useEffect(() => {
    if (phase !== 'line-pause') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return;
      e.preventDefault();
      handleNext();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [phase, handleNext]);

  const activePlayerNode =
    activeCard && rep.nodes[activeCard.nodeKey]?.kind === 'player'
      ? (rep.nodes[activeCard.nodeKey] as RepertoirePlayerNode)
      : null;

  const activeNodeRecord = activeCard
    ? progressMap.get(`${rep.id}|${activeCard.nodeKey}`)
    : undefined;

  const expectedMoveUci =
    phase === 'blunder-punish' && activeBlunder
      ? activeBlunder.decoded.replyUci
      : activePlayerNode
        ? activeNodeRecord?.overrideMoveUci || activePlayerNode.best.uci
        : '';

  const showingArrow =
    (phase === 'your-move' && activeCard !== null && (activeCard.guided || hintShown)) ||
    (phase === 'blunder-punish' && activeBlunder !== null && hintShown);

  const boardShapes = useMemo<DrawShape[]>(() => {
    const shapes: DrawShape[] = [];
    if (options.showIdealSquares) {
      shapes.push(...parseBlueprintShapes(rep, boardFen));
    }
    if (showingArrow && expectedMoveUci.length >= 4) {
      shapes.push({
        orig: expectedMoveUci.slice(0, 2) as Key,
        dest: expectedMoveUci.slice(2, 4) as Key,
        brush: 'blue',
      });
    }
    return shapes;
  }, [options.showIdealSquares, rep, boardFen, showingArrow, expectedMoveUci]);

  const formattedLineSteps = useMemo(() => {
    const rootFen = rep.nodes[rep.root]?.fen ?? new Chess().fen();
    return formatMoveSequence(
      rootFen,
      lineMoves.map((m) => m.uci),
      notationStyle
    );
  }, [rep, lineMoves, notationStyle]);

  const scheduleChainReply = useCallback(
    (chainCard: Extract<NextSrsCard, { kind: 'chain' }>, currentFen: string, currentMoves: LineMove[]) => {
      clearTimer();
      const gen = lineGenRef.current;
      setPhase('opponent-thinking');

      timerRef.current = window.setTimeout(() => {
        if (lineGenRef.current !== gen) return;
        timerRef.current = null;
        try {
          const sim = new Chess(currentFen);
          const moveNumber = sim.moveNumber();
          const mv = applyUciMove(sim, chainCard.oppMoveUci);
          if (!mv) {
            const fallback = computeSwitchFallback(progressMapRef.current);
            setPendingNextCard(fallback);
            setPauseReason('switch');
            setPhase('line-pause');
            return;
          }
          playChessMoveSound(mv, sim.inCheck());
          setLineMoves([
            ...currentMoves,
            {
              ply: currentMoves.length + 1,
              uci: chainCard.oppMoveUci,
              san: mv.san,
              color: mv.color,
              moveNumber,
            },
          ]);
          setBoardFen(sim.fen());
          setLastMove([mv.from as Key, mv.to as Key]);
          setActiveCard({
            nodeKey: chainCard.nextNodeKey,
            guided: chainCard.guided,
            reason: chainCard.reason,
            contextMode: chainCard.contextMode,
            leakInfo: chainCard.leakInfo,
          });
          setFeedback(null);
          setHintShown(false);
          setMissedCurrentCard(false);
          setNodeStartTime(Date.now());
          setPhase('your-move');
        } catch {
          const fallback = computeSwitchFallback(progressMapRef.current);
          setPendingNextCard(fallback);
          setPauseReason('switch');
          setPhase('line-pause');
        }
      }, OPP_REPLY_DELAY_MS);
    },
    [clearTimer, computeSwitchFallback]
  );

  const handleUseMyMove = async (altUci: string) => {
    if (!activeCard || !activePlayerNode) return;
    await onOverrideMove(activeCard.nodeKey, altUci);
    const nextMap = new Map(progressMapRef.current);
    const existing = nextMap.get(`${rep.id}|${activeCard.nodeKey}`);
    if (existing) {
      nextMap.set(existing.id, { ...existing, overrideMoveUci: altUci });
    }
    try {
      const sim = new Chess(boardFen);
      const moveNumber = sim.moveNumber();
      const mv = applyUciMove(sim, altUci);
      if (mv) {
        playChessMoveSound(mv, sim.inCheck());
        setLineMoves((prev) => [
          ...prev,
          { ply: prev.length + 1, uci: altUci, san: mv.san, color: mv.color, moveNumber },
        ]);
        setBoardFen(sim.fen());
        setLastMove([mv.from as Key, mv.to as Key]);
      }
    } catch {
      // ignore
    }
    setFeedback({ tone: 'good', title: 'Saved as your move!' });
    setSchedulePill({ tone: 'good', text: 'Custom move saved for future reviews' });
    setPendingNextCard(computeSwitchFallback(nextMap));
    setPauseReason('custom_override');
    setPhase('line-pause');
  };

  const recordMiss = (wrongUci: string | undefined, playedLabel: string, moveNo: number) => {
    if (!activeCard || !activePlayerNode || missedCurrentCard) return;
    const elapsedMs = Date.now() - nodeStartTime;
    const existing = progressMapRef.current.get(`${rep.id}|${activeCard.nodeKey}`);
    const expectedFormatted = formatUciMove(boardFen, expectedMoveUci, notationStyle);

    const res = applySrsAttempt({
      existing,
      repId: rep.id,
      nodeKey: activeCard.nodeKey,
      mode: 'unguided',
      outcome: 'wrong',
      elapsedMs,
      paceMs: paceMsRef.current,
      ply: activePlayerNode.ply,
      contextMode: activeCard.contextMode,
      source: existing?.source,
      playedWrongUci: wrongUci,
      logReview: true,
      now: new Date(),
    });
    void onSaveProgress(res.record);
    const session = sessionRef.current;
    session.cardsDone++;
    session.retestQueue.set(activeCard.nodeKey, {
      readyAt: session.cardsDone + RETEST_GAP_CARDS,
      readyAfterMs: Date.now() + RETEST_MIN_TIME_MS,
      wasMiss: true,
    });
    void savePersistedRetestState(rep.id, session.cardsDone, session.retestQueue);
    void recordPillarEvidence('openingMastery', {
      solved: false,
      quality: 'fail',
      source: 'srs',
    });
    setMissedCurrentCard(true);
    setSchedulePill({ tone: 'bad', text: `Missed · Testing again in ${RETEST_GAP_CARDS} cards` });
    setRunStats((prev) => ({
      ...prev,
      moves: prev.moves + 1,
      missed: [...prev.missed, { moveNumber: moveNo, expected: expectedFormatted, played: playedLabel }],
    }));
  };

  const handleShowHint = () => {
    if (phase !== 'your-move' && phase !== 'blunder-punish') return;
    sfx.play('toggle');
    setHintShown(true);

    if (phase === 'your-move' && activeCard && !activeCard.guided && activePlayerNode) {
      const moveNo = Math.floor(activePlayerNode.ply / 2) + 1;
      recordMiss(undefined, 'used hint', moveNo);
    }
  };

  const handleBoardMove = async (from: string, to: string, promotion?: string) => {
    if (phase !== 'your-move' && phase !== 'blunder-punish') {
      setSnapVersion((v) => v + 1);
      return;
    }

    let chess: Chess;
    try {
      chess = new Chess(boardFen);
    } catch {
      setSnapVersion((v) => v + 1);
      return;
    }

    const moveNumber = chess.moveNumber();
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

    // --- Punishing an opponent blunder ---
    if (phase === 'blunder-punish' && activeBlunder) {
      const bestReply = activeBlunder.decoded.replyUci;
      const tagLabel = TAG_LABELS[activeBlunder.decoded.tagName];
      if (playedUci === bestReply) {
        playChessMoveSound(mv, chess.inCheck());
        setBoardFen(chess.fen());
        setLastMove([from as Key, to as Key]);
        setLineMoves((prev) => [
          ...prev,
          { ply: prev.length + 1, uci: playedUci, san: mv.san, color: mv.color, moveNumber },
        ]);
        setFeedback({ tone: 'good', title: `Nice punish! (${tagLabel})` });
        setPendingNextCard(computeSwitchFallback(progressMapRef.current));
        setPauseReason('punished_blunder');
        setPhase('line-pause');
      } else {
        sfx.play('wrong');
        setSnapVersion((v) => v + 1);
        setHintShown(true);
        const expectedFormatted = formatUciMove(boardFen, bestReply, notationStyle);
        setFeedback({
          tone: 'bad',
          title: `Best punishment: ${expectedFormatted}`,
          detail: tagLabel,
        });
      }
      return;
    }

    // --- Unified SRS move handling ---
    if (phase === 'your-move' && activeCard && activePlayerNode) {
      const existing = progressMapRef.current.get(`${rep.id}|${activeCard.nodeKey}`);
      const override = existing?.overrideMoveUci;
      const verdict = gradeOpeningMove(activePlayerNode, playedUci, override);

      if (verdict.kind === 'perfect') {
        playChessMoveSound(mv, chess.inCheck());
        const nextFen = chess.fen();
        const nextMoves: LineMove[] = [
          ...lineMoves,
          { ply: lineMoves.length + 1, uci: playedUci, san: mv.san, color: mv.color, moveNumber },
        ];
        setBoardFen(nextFen);
        setLastMove([from as Key, to as Key]);
        setLineMoves(nextMoves);
        setFeedback(null);

        const nextMap = new Map(progressMapRef.current);
        const session = sessionRef.current;
        const secStr = (elapsedMs / 1000).toFixed(1);

        if (!missedCurrentCard) {
          const res = applySrsAttempt({
            existing,
            repId: rep.id,
            nodeKey: activeCard.nodeKey,
            mode: activeCard.guided ? 'guided' : 'unguided',
            outcome: 'perfect',
            elapsedMs,
            paceMs: paceMsRef.current,
            ply: activePlayerNode.ply,
            contextMode: activeCard.contextMode,
            source: existing?.source,
            practiceAheadSandbox: Boolean(activeCard.allCaughtUp),
            logReview: !activeCard.guided,
            now: new Date(),
          });
          if (!res.sandbox) {
            void onSaveProgress(res.record);
            nextMap.set(res.record.id, res.record);
          }
          session.cardsDone++;
          if (res.needsSessionRetest) {
            session.retestQueue.set(activeCard.nodeKey, {
              readyAt: session.cardsDone + RETEST_GAP_CARDS,
              readyAfterMs: Date.now() + RETEST_MIN_TIME_MS,
              wasMiss: false,
            });
          } else {
            session.retestQueue.delete(activeCard.nodeKey);
          }
          void savePersistedRetestState(rep.id, session.cardsDone, session.retestQueue);

          if (!activeCard.guided && !res.sandbox) {
            unguidedReviewsCompletedRef.current++;
            if (unguidedReviewsCompletedRef.current % 10 === 0) {
              void incrementSessionsCompleted();
            }
            void recordPillarEvidence('openingMastery', {
              solved: true,
              quality:
                res.rating === 'instant'
                  ? 'perfect'
                  : res.rating === 'solid'
                    ? 'good'
                    : 'hard',
              source: 'srs',
            });
          }

          if (res.sandbox) {
            setSchedulePill({ tone: 'info', text: res.nextIntervalLabel });
            setRunStats((prev) => ({
              ...prev,
              moves: prev.moves + 1,
              rightFirstTry: prev.rightFirstTry + 1,
            }));
          } else if (res.rating === 'guided') {
            setSchedulePill({ tone: 'info', text: `Learned · Testing from memory in ${RETEST_GAP_CARDS} cards` });
            setRunStats((prev) => ({
              ...prev,
              moves: prev.moves + 1,
              rightFirstTry: prev.rightFirstTry + 1,
              learnedCount: prev.learnedCount + 1,
            }));
          } else if (res.rating === 'instant') {
            setSchedulePill({ tone: 'good', text: `⚡ Instant (${secStr}s) · ${res.nextIntervalLabel}` });
            setRunStats((prev) => ({
              ...prev,
              moves: prev.moves + 1,
              rightFirstTry: prev.rightFirstTry + 1,
              totalUnguidedMs: prev.totalUnguidedMs + elapsedMs,
              unguidedCount: prev.unguidedCount + 1,
            }));
          } else if (res.rating === 'solid') {
            setSchedulePill({ tone: 'good', text: `✓ Solid (${secStr}s) · ${res.nextIntervalLabel}` });
            setRunStats((prev) => ({
              ...prev,
              moves: prev.moves + 1,
              rightFirstTry: prev.rightFirstTry + 1,
              totalUnguidedMs: prev.totalUnguidedMs + elapsedMs,
              unguidedCount: prev.unguidedCount + 1,
            }));
          } else {
            setSchedulePill({ tone: 'warn', text: `⏱ A bit slow (${secStr}s) · ${res.nextIntervalLabel}` });
            setRunStats((prev) => ({
              ...prev,
              moves: prev.moves + 1,
              rightFirstTry: prev.rightFirstTry + 1,
              totalUnguidedMs: prev.totalUnguidedMs + elapsedMs,
              unguidedCount: prev.unguidedCount + 1,
            }));
          }
        } else {
          // User already missed once on this card — keep it queued for an unguided retry
          session.cardsDone++;
          session.retestQueue.set(activeCard.nodeKey, {
            readyAt: session.cardsDone + RETEST_GAP_CARDS,
            readyAfterMs: Date.now() + RETEST_MIN_TIME_MS,
            wasMiss: true,
          });
          void savePersistedRetestState(rep.id, session.cardsDone, session.retestQueue);
        }

        // Optional: occasionally mix in an opponent blunder after a clean move
        if (
          optionsRef.current.opponentBlunders &&
          !blunderTriggeredInRunRef.current &&
          activePlayerNode.next &&
          rep.nodes[activePlayerNode.next]?.kind === 'opponent' &&
          Math.random() < 0.2
        ) {
          const mistake = pickMistakeDeviation(rep, activePlayerNode.next);
          if (mistake) {
            blunderTriggeredInRunRef.current = true;
            clearTimer();
            const gen = lineGenRef.current;
            setPhase('opponent-thinking');
            timerRef.current = window.setTimeout(() => {
              if (lineGenRef.current !== gen) return;
              timerRef.current = null;
              try {
                const sim = new Chess(nextFen);
                const oppMoveNo = sim.moveNumber();
                const oppMv = applyUciMove(sim, mistake.uci);
                if (oppMv) {
                  playChessMoveSound(oppMv, sim.inCheck());
                  setLineMoves([
                    ...nextMoves,
                    {
                      ply: nextMoves.length + 1,
                      uci: mistake.uci,
                      san: oppMv.san,
                      color: oppMv.color,
                      moveNumber: oppMoveNo,
                    },
                  ]);
                  setBoardFen(sim.fen());
                  setLastMove([oppMv.from as Key, oppMv.to as Key]);
                  setActiveBlunder(mistake);
                  setHintShown(false);
                  setFeedback(null);
                  setNodeStartTime(Date.now());
                  setPhase('blunder-punish');
                  return;
                }
              } catch {
                // fall through
              }
              setPendingNextCard(computeSwitchFallback(nextMap));
              setPauseReason('switch');
              setPhase('line-pause');
            }, OPP_REPLY_DELAY_MS);
            return;
          }
        }

        // Next card via unified SRS scheduler
        const nextCard = pickNextSrsCard({
          rep,
          band: bandRef.current,
          progressMap: nextMap,
          session,
          paceMs: paceMsRef.current,
          gameLeakMap: gameLeakMapRef.current,
          currentNodeKey: activeCard.nodeKey,
          now: Date.now(),
        });

        if (nextCard?.kind === 'chain') {
          scheduleChainReply(nextCard, nextFen, nextMoves);
        } else {
          setPendingNextCard(nextCard);
          setPauseReason('switch');
          setPhase('line-pause');
        }
        return;
      }

      if (verdict.kind === 'sound_alt') {
        sfx.play('toggle');
        setSnapVersion((v) => v + 1);
        const expectedFormatted = formatUciMove(boardFen, verdict.expectedUci, notationStyle);
        let altScheduleNote = '';
        if (!activeCard.guided && !missedCurrentCard) {
          const altRes = applySrsAttempt({
            existing,
            repId: rep.id,
            nodeKey: activeCard.nodeKey,
            mode: 'unguided',
            outcome: 'sound_alt',
            elapsedMs,
            paceMs: paceMsRef.current,
            ply: activePlayerNode.ply,
            contextMode: activeCard.contextMode,
            source: existing?.source,
            practiceAheadSandbox: Boolean(activeCard.allCaughtUp),
            logReview: true,
            now: new Date(),
          });
          if (!altRes.sandbox) {
            void onSaveProgress(altRes.record);
            sessionRef.current.retestQueue.delete(activeCard.nodeKey);
            void savePersistedRetestState(
              rep.id,
              sessionRef.current.cardsDone,
              sessionRef.current.retestQueue
            );
          }
          altScheduleNote = ` ${altRes.nextIntervalLabel}.`;
          setSchedulePill({ tone: 'warn', text: `Sound alternative · ${altRes.nextIntervalLabel}` });
        }
        setFeedback({
          tone: 'warn',
          title: 'Also a good move!',
          detail: `The main plan here is ${expectedFormatted}.${altScheduleNote}`,
          altUci: playedUci,
        });
        return;
      }

      // Wrong move
      sfx.play('wrong');
      setSnapVersion((v) => v + 1);
      const expectedFormatted = formatUciMove(boardFen, verdict.expectedUci, notationStyle);
      const playedFormatted = formatUciMove(boardFen, playedUci, notationStyle);
      const prevWrong = existing?.lastWrongUci;
      recordMiss(playedUci, playedFormatted, moveNumber);
      setHintShown(true);

      const extraNote =
        prevWrong && prevWrong !== playedUci
          ? ` (Watch out: you also played ${formatUciMove(boardFen, prevWrong, notationStyle)} here before.)`
          : prevWrong === playedUci
            ? ' (You played this same mistake here before.)'
            : '';

      setFeedback({
        tone: 'bad',
        title: `Try ${expectedFormatted}`,
        detail: `${activePlayerNode.explanation ?? ''}${extraNote}`.trim() || undefined,
      });
    }
  };

  const currentMoveNumber = useMemo(() => {
    if (activePlayerNode) return Math.floor(activePlayerNode.ply / 2) + 1;
    try {
      return new Chess(boardFen).moveNumber();
    } catch {
      return Math.floor(lineMoves.length / 2) + 1;
    }
  }, [activePlayerNode, boardFen, lineMoves.length]);

  const expectedFormatted = expectedMoveUci
    ? formatUciMove(boardFen, expectedMoveUci, notationStyle)
    : '';

  const avgUnguidedSec =
    runStats.unguidedCount > 0
      ? (runStats.totalUnguidedMs / 1000 / runStats.unguidedCount).toFixed(1)
      : null;

  const badgeMeta: Record<SrsCardReason, { label: string; cls: string; prompt: string }> = {
    new: {
      label: 'NEW MOVE',
      cls: 'bg-[#7fb069]/18 text-[#9ad082]',
      prompt: `Play ${expectedFormatted} (follow the arrow)`,
    },
    retest: {
      label: 'TEST FROM MEMORY',
      cls: 'bg-[#5c9ce6]/20 text-[#92c2f7]',
      prompt: 'You just learned this — play it without the arrow',
    },
    retry: {
      label: 'TRY AGAIN',
      cls: 'bg-[#d4b483]/20 text-[#d4b483]',
      prompt: 'Play from memory — you missed this a moment ago',
    },
    game_leak: {
      label: 'FROM YOUR GAME',
      cls: 'bg-[#d96b52]/20 text-[#f08c75]',
      prompt: activeCard?.leakInfo
        ? `You missed this vs ${activeCard.leakInfo.opponent} (move ${activeCard.leakInfo.moveNumber})`
        : 'From one of your recent games',
    },
    trouble: {
      label: 'TROUBLE SPOT',
      cls: 'bg-[#d4b483]/20 text-[#d4b483]',
      prompt: 'A move you’ve hesitated on — play from memory',
    },
    review: {
      label: 'REVIEW',
      cls: 'bg-[#7fb069]/15 text-[#9ad082]',
      prompt: 'Play your move from memory',
    },
    ahead: {
      label: 'BONUS PRACTICE',
      cls: 'bg-[#212c26] text-[#b8c6bd]',
      prompt: 'All caught up — practicing ahead of schedule',
    },
  };

  const activeBadge = activeCard ? badgeMeta[activeCard.reason] : badgeMeta.review;
  const oppNodeObj =
    activeCard && rep.nodes[activeCard.nodeKey]?.kind === 'opponent'
      ? (rep.nodes[activeCard.nodeKey] as RepertoireOpponentNode)
      : null;
  void oppNodeObj;

  return (
    <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
      <div className="flex w-full flex-col items-center">
        <ChessBoard
          fen={boardFen}
          orientation={rep.color}
          mode={phase === 'your-move' || phase === 'blunder-punish' ? 'play' : 'viewOnly'}
          interactiveColor={rep.color}
          lastMove={lastMove}
          shapes={boardShapes}
          boardSyncKey={snapVersion}
          onMove={handleBoardMove}
          sizeClass="w-full max-w-[540px]"
        />
      </div>

      <section className="kyoto-surface flex min-w-0 flex-col gap-3.5 p-4 sm:p-5">
        {/* Status / Pause Card */}
        {phase === 'line-pause' ? (
          <div className="kyoto-inset space-y-3 p-4">
            <div className="flex items-center gap-2 text-[#7fb069]">
              <CheckCircle2 className="h-5 w-5 shrink-0" />
              <h2 className="text-base font-semibold text-[#e8ece6]">
                {pauseReason === 'punished_blunder'
                  ? 'Blunder punished!'
                  : pauseReason === 'custom_override'
                    ? 'Saved your move!'
                    : 'Nice sequence!'}
              </h2>
            </div>

            {runStats.moves > 0 && (
              <div className="font-mono text-xs text-[#b8c6bd]">
                {runStats.rightFirstTry} / {runStats.moves} right first try
                {avgUnguidedSec ? ` · avg ${avgUnguidedSec}s per move` : ''}
                {runStats.learnedCount > 0 && runStats.unguidedCount === 0
                  ? ` · ${runStats.learnedCount} new ${runStats.learnedCount === 1 ? 'move' : 'moves'} queued for memory test`
                  : ''}
              </div>
            )}

            {runStats.missed.length > 0 && (
              <div className="space-y-1 text-xs">
                <div className="text-[11px] font-semibold text-[#d4b483]">Coming back soon</div>
                <div className="flex flex-wrap gap-1.5">
                  {runStats.missed.map((m, i) => (
                    <span
                      key={`${m.moveNumber}-${i}`}
                      className="rounded-lg bg-[#18201c] px-2 py-1 font-mono text-[11px] text-[#f08c75]"
                    >
                      {m.moveNumber}. {m.expected}{' '}
                      <span className="text-[#85948b]">
                        ({m.played === 'used hint' ? 'used hint' : `played ${m.played}`})
                      </span>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {pendingNextCard && (
              <div className="text-xs text-[#85948b]">
                Up next:{' '}
                <span className="font-medium text-[#d6dfd9]">
                  {pendingNextCard.reason === 'retest'
                    ? 'Test a move you just learned from memory'
                    : pendingNextCard.reason === 'retry'
                      ? 'Retry a move you missed'
                      : pendingNextCard.reason === 'game_leak'
                        ? 'Fix a mistake from your recent game'
                        : pendingNextCard.reason === 'trouble'
                          ? 'Practice a trouble spot'
                          : pendingNextCard.reason === 'new'
                            ? 'Learn a new move'
                            : pendingNextCard.allCaughtUp
                              ? 'Bonus review ahead of schedule'
                              : 'Due review'}
                </span>
              </div>
            )}

            <div className="flex items-center gap-3 pt-1">
              <button
                type="button"
                onClick={handleNext}
                className="flex h-10 items-center justify-center gap-2 rounded-full bg-[#7fb069] px-5 text-sm font-semibold text-[#111614] transition hover:bg-[#91bf7c] cursor-pointer"
              >
                Next
                <ArrowRight className="h-4 w-4" />
              </button>
              <span className="text-[11px] text-[#85948b]">or press Enter</span>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              {phase === 'blunder-punish' ? (
                <span className="rounded-full bg-[#d4b483]/20 px-2.5 py-0.5 text-[11px] font-semibold tracking-wide text-[#d4b483]">
                  OPPONENT SLIPPED
                </span>
              ) : phase === 'opponent-thinking' ? (
                <span className="rounded-full bg-[#212c26] px-2.5 py-0.5 text-[11px] font-semibold tracking-wide text-[#a8b5ac]">
                  OPPONENT REPLYING…
                </span>
              ) : phase === 'replaying' ? (
                <span className="rounded-full bg-[#212c26] px-2.5 py-0.5 text-[11px] font-semibold tracking-wide text-[#a8b5ac]">
                  SETTING UP…
                </span>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold tracking-wide ${activeBadge.cls}`}>
                    {activeBadge.label}
                  </span>
                  {activeCard?.contextMode === 'cold' && (
                    <span className="rounded-full bg-[#212c26] px-2 py-0.5 text-[10px] font-medium text-[#d4b483]">
                      Cold Start
                    </span>
                  )}
                </div>
              )}
              <span className="font-mono text-xs text-[#85948b]">Move {currentMoveNumber}</span>
            </div>

            {phase === 'your-move' && activePlayerNode && activeCard && (
              <div className="space-y-1">
                <div className="text-sm font-medium text-[#e8ece6]">
                  {activeCard.guided ? (
                    <>
                      Play{' '}
                      <span className="font-mono font-semibold text-[#7fb069]">
                        {expectedFormatted}
                      </span>{' '}
                      <span className="text-[#85948b]">(follow the arrow)</span>
                    </>
                  ) : (
                    activeBadge.prompt
                  )}
                </div>
                {activeCard.guided && activePlayerNode.explanation && (
                  <p className="text-xs leading-relaxed text-[#a8b5ac]">
                    {activePlayerNode.explanation}
                  </p>
                )}
              </div>
            )}

            {phase === 'blunder-punish' && activeBlunder && (
              <div className="text-sm font-medium text-[#e8ece6]">
                Your opponent just made a mistake — find the punishing move!
              </div>
            )}

            {(phase === 'opponent-thinking' || phase === 'replaying') && (
              <div className="text-sm text-[#a8b5ac]">
                {phase === 'replaying' ? 'Replaying moves to your position…' : 'Watching opponent’s reply…'}
              </div>
            )}
          </div>
        )}

        {/* Transparent SRS scheduling pill */}
        {schedulePill && (
          <div
            className={`inline-flex w-fit items-center rounded-full px-3 py-1 font-mono text-[11px] font-medium ${
              schedulePill.tone === 'good'
                ? 'bg-[#7fb069]/15 text-[#9ad082]'
                : schedulePill.tone === 'warn'
                  ? 'bg-[#d4b483]/15 text-[#d4b483]'
                  : schedulePill.tone === 'bad'
                    ? 'bg-[#d96b52]/15 text-[#f08c75]'
                    : 'bg-[#5c9ce6]/15 text-[#92c2f7]'
            }`}
          >
            {schedulePill.text}
          </div>
        )}

        {/* Feedback Banner */}
        {feedback && (
          <div
            className={`rounded-xl px-3.5 py-2.5 text-xs ${
              feedback.tone === 'good'
                ? 'bg-[#7fb069]/18 text-[#9ad082]'
                : feedback.tone === 'warn'
                  ? 'bg-[#d4b483]/18 text-[#d4b483]'
                  : 'bg-[#d96b52]/18 text-[#f08c75]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
              <span>{feedback.title}</span>
              {feedback.altUci && phase === 'your-move' && (
                <button
                  type="button"
                  onClick={() => void handleUseMyMove(feedback.altUci!)}
                  className="rounded-full bg-[#d4b483] px-2.5 py-1 text-[11px] font-semibold text-[#111614] transition hover:bg-[#e1c497] cursor-pointer"
                >
                  Use my move instead
                </button>
              )}
            </div>
            {feedback.detail && <div className="mt-1 opacity-90">{feedback.detail}</div>}
          </div>
        )}

        {/* Current Line Moves */}
        {formattedLineSteps.length > 0 && (
          <div className="kyoto-inset flex flex-wrap items-center gap-x-1.5 gap-y-1 px-3 py-2 font-mono text-xs text-[#c5d1c9]">
            {formattedLineSteps.map((step) => (
              <span key={step.ply} className="whitespace-nowrap">
                {step.prefix && <span className="text-[#85948b]">{step.prefix}</span>}
                {step.label}
              </span>
            ))}
            {(phase === 'your-move' || phase === 'blunder-punish') && (
              <span className="font-semibold text-[#7fb069]">?</span>
            )}
          </div>
        )}

        {/* Show hint button while playing from memory */}
        {(phase === 'your-move' || phase === 'blunder-punish') && !showingArrow && (
          <div>
            <button
              type="button"
              onClick={handleShowHint}
              className="flex h-9 items-center gap-1.5 rounded-full bg-[#212c26] px-4 text-xs font-medium text-[#d6dfd9] transition hover:bg-[#2a3730] cursor-pointer"
            >
              <Lightbulb className="h-3.5 w-3.5 text-[#d4b483]" />
              Show hint
            </button>
          </div>
        )}

        {/* Minimal collapsed optional extras */}
        <div className="mt-auto border-t border-white/5 pt-3">
          <button
            type="button"
            onClick={() => setOptionsOpen((o) => !o)}
            className="flex w-full items-center justify-between px-1 pb-1 text-xs font-semibold text-[#a8b5ac] transition hover:text-[#e8ece6] cursor-pointer"
          >
            <span className="inline-flex items-center gap-1.5">
              <Settings2 className="h-3.5 w-3.5" />
              Options
            </span>
            <ChevronDown
              className={`h-3.5 w-3.5 text-[#85948b] transition-transform ${
                optionsOpen ? 'rotate-180' : ''
              }`}
            />
          </button>

          {optionsOpen && (
            <div className="space-y-0.5 pt-1">
              <ToggleRow
                label="Mix in opponent blunders"
                checked={options.opponentBlunders}
                onChange={(v) => onChangeOptions({ ...options, opponentBlunders: v })}
              />
              <ToggleRow
                label="Show ideal piece squares"
                checked={options.showIdealSquares}
                onChange={(v) => onChangeOptions({ ...options, showIdealSquares: v })}
              />
              {options.showIdealSquares && (
                <div className="flex items-center gap-3 px-2.5 pt-1 text-[11px] text-[#85948b]">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-[#7fb069]" />
                    In place
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-[#d4b483]" />
                    Target square
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
