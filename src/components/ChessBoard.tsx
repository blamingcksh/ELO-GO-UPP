import React, { useEffect, useRef, useState } from 'react';
import { Chess, type Square } from 'chess.js';
import { Chessground } from 'chessground';
import type { Api } from 'chessground/api';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { useBoardTheme } from '../engine/boardTheme';
import type { Color } from '../types';

export interface ChessBoardProps {
  fen: string;
  orientation?: Color;
  mode?: 'play' | 'selectSquare' | 'viewOnly';
  interactiveColor?: Color | 'both';
  lastMove?: [Key, Key];
  shapes?: DrawShape[];
  highlightedSquares?: string[];
  fogMode?: 'none' | 'ghost' | 'blind';
  onMove?: (from: string, to: string, promotion?: string) => void;
  onSquareClick?: (square: string) => void;
  sizeClass?: string;
  boardSyncKey?: number | string;
}

const EMPTY_SHAPES: DrawShape[] = [];
const EMPTY_SQUARES: string[] = [];

const PROMO_PIECES: Array<{
  type: 'q' | 'r' | 'b' | 'n';
  label: string;
  whiteGlyph: string;
  blackGlyph: string;
}> = [
  { type: 'q', label: 'Queen', whiteGlyph: '♕', blackGlyph: '♛' },
  { type: 'r', label: 'Rook', whiteGlyph: '♖', blackGlyph: '♜' },
  { type: 'b', label: 'Bishop', whiteGlyph: '♗', blackGlyph: '♝' },
  { type: 'n', label: 'Knight', whiteGlyph: '♘', blackGlyph: '♞' },
];

function computeDests(fen: string): Map<Key, Key[]> {
  const dests = new Map<Key, Key[]>();
  try {
    const chess = new Chess(fen);
    const moves = chess.moves({ verbose: true });
    for (const m of moves) {
      const from = m.from as Key;
      const list = dests.get(from) ?? [];
      if (!list.includes(m.to as Key)) {
        list.push(m.to as Key);
      }
      dests.set(from, list);
    }
  } catch {
    // ignore invalid intermediate FEN
  }
  return dests;
}

export const ChessBoard: React.FC<ChessBoardProps> = ({
  fen,
  orientation = 'w',
  mode = 'play',
  interactiveColor,
  lastMove,
  shapes = EMPTY_SHAPES,
  highlightedSquares = EMPTY_SQUARES,
  fogMode = 'none',
  onMove,
  onSquareClick,
  sizeClass = 'w-full max-w-[520px]',
  boardSyncKey = 0,
}) => {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const boardRef = useRef<HTMLDivElement | null>(null);
  const apiRef = useRef<Api | null>(null);

  const [pendingPromo, setPendingPromo] = useState<{ from: string; to: string; color: Color } | null>(null);

  // Keep latest callbacks & values in refs so chessground listeners and memoized effects never go stale
  const onMoveRef = useRef(onMove);
  const onSquareClickRef = useRef(onSquareClick);
  const modeRef = useRef(mode);
  const fenRef = useRef(fen);
  const lastMoveRef = useRef(lastMove);
  const shapesRef = useRef(shapes);
  const highlightedRef = useRef(highlightedSquares);

  onMoveRef.current = onMove;
  onSquareClickRef.current = onSquareClick;
  modeRef.current = mode;
  fenRef.current = fen;
  lastMoveRef.current = lastMove;
  shapesRef.current = shapes;
  highlightedRef.current = highlightedSquares;

  const lastMoveKey = lastMove ? `${lastMove[0]}-${lastMove[1]}` : '';
  const shapesKey = shapes.map((s) => `${s.orig}>${s.dest ?? ''}:${s.brush ?? ''}`).join('|');
  const highlightKey = highlightedSquares.join(',');

  useEffect(() => {
    if (!boardRef.current) return;

    const api = Chessground(boardRef.current, {
      fen,
      orientation: orientation === 'w' ? 'white' : 'black',
      coordinates: true,
      viewOnly: false,
      animation: { enabled: true, duration: 150 },
      highlight: { lastMove: true, check: true },
      drawable: { enabled: false, visible: true },
      selectable: { enabled: true },
      draggable: { enabled: true, showGhost: true },
    });

    apiRef.current = api;

    let rafId: number | null = null;
    let lastW = 0;
    let lastH = 0;
    let disposed = false;

    const syncBounds = (force = false) => {
      if (disposed || !wrapperRef.current) return;
      const rect = wrapperRef.current.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (w <= 0 || h <= 0) return;
      if (!force && w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      api.redrawAll();
    };

    const scheduleSync = (force = false) => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        syncBounds(force);
      });
    };

    const ro = new ResizeObserver(() => {
      scheduleSync(false);
    });
    if (wrapperRef.current) ro.observe(wrapperRef.current);

    // Post-paint sync, font-load sync, and iPad rotation / Safari viewport sync
    scheduleSync(true);
    const onViewportChange = () => scheduleSync(true);
    window.addEventListener('orientationchange', onViewportChange);
    window.visualViewport?.addEventListener('resize', onViewportChange);
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (!disposed) scheduleSync(true);
      });
    }

    return () => {
      disposed = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      window.removeEventListener('orientationchange', onViewportChange);
      window.visualViewport?.removeEventListener('resize', onViewportChange);
      ro.disconnect();
      api.destroy();
      apiRef.current = null;
    };
  }, []);

  useEffect(() => {
    setPendingPromo(null);
  }, [fen, mode]);

  const cancelPromotion = () => {
    setPendingPromo(null);
    apiRef.current?.set({
      fen: fenRef.current,
      lastMove: lastMoveRef.current,
      movable: {
        dests: modeRef.current === 'play' ? computeDests(fenRef.current) : new Map(),
      },
    });
  };

  useEffect(() => {
    if (!pendingPromo) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelPromotion();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingPromo]);

  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;

    let turn: 'white' | 'black' = 'white';
    let inCheck = false;
    try {
      const c = new Chess(fen);
      turn = c.turn() === 'w' ? 'white' : 'black';
      inCheck = c.inCheck();
    } catch {
      // ignore
    }

    const movableColor: 'white' | 'black' | 'both' | undefined =
      mode !== 'play'
        ? undefined
        : interactiveColor === 'both'
          ? 'both'
          : interactiveColor === 'w'
            ? 'white'
            : interactiveColor === 'b'
              ? 'black'
              : turn;

    if (mode !== 'play') {
      api.cancelMove();
      api.selectSquare(null);
    }

    api.set({
      fen,
      orientation: orientation === 'w' ? 'white' : 'black',
      turnColor: turn,
      check: inCheck,
      lastMove: lastMoveRef.current,
      viewOnly: false,
      draggable: {
        enabled: mode === 'play',
        showGhost: true,
      },
      selectable: {
        enabled: mode === 'play' || mode === 'selectSquare',
      },
      movable: {
        free: false,
        color: movableColor,
        dests: mode === 'play' ? computeDests(fen) : new Map(),
        showDests: mode === 'play',
        events: {
          after: (orig, dest) => {
            if (modeRef.current !== 'play') {
              apiRef.current?.set({ fen: fenRef.current, lastMove: lastMoveRef.current });
              return;
            }
            try {
              const c = new Chess(fenRef.current);
              const piece = c.get(orig as Square);
              const isPromo =
                piece?.type === 'p' &&
                ((piece.color === 'w' && dest[1] === '8') || (piece.color === 'b' && dest[1] === '1'));
              if (isPromo) {
                setPendingPromo({ from: orig, to: dest, color: piece.color });
                return;
              }
              onMoveRef.current?.(orig, dest);
            } catch {
              apiRef.current?.set({ fen: fenRef.current, lastMove: lastMoveRef.current });
            }
          },
        },
      },
      events: {
        select: (key) => {
          if (modeRef.current === 'selectSquare') {
            onSquareClickRef.current?.(key);
          }
        },
      },
    });
  }, [fen, orientation, mode, interactiveColor, lastMoveKey, boardSyncKey]);

  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    const highlightShapes: DrawShape[] = highlightedRef.current.map((sq) => ({
      orig: sq as Key,
      brush: 'green',
    }));
    api.setAutoShapes([...shapesRef.current, ...highlightShapes]);
  }, [shapesKey, highlightKey]);

  const activeBoardTheme = useBoardTheme();
  const fogClass =
    fogMode === 'blind' ? 'fog-blind' : fogMode === 'ghost' ? 'fog-ghost' : '';
  const modeClass = mode === 'viewOnly' ? 'cg-view-only' : '';
  const themeClass = activeBoardTheme === 'green' ? 'board-green' : 'board-bamboo';

  return (
    <div
      className={`kyoto-plinth ${themeClass} relative ${sizeClass} select-none p-2.5 sm:p-3`}
    >
      <div
        ref={wrapperRef}
        className={`relative aspect-square w-full overflow-hidden rounded-[12px] bg-[#18201c] ${fogClass} ${modeClass}`}
      >
        <div
          ref={boardRef}
          className="crucible-board absolute inset-0"
        />
      </div>

      {fogMode !== 'none' && (
        <div className="pointer-events-none absolute top-4 right-4 rounded-full bg-[#111614]/85 px-2.5 py-0.5 font-mono text-[10px] font-semibold tracking-wider text-[#e8ece6] backdrop-blur-xs">
          {fogMode === 'blind' ? 'HIDDEN' : 'BLUR'}
        </div>
      )}

      {pendingPromo && (
        <div
          role="dialog"
          aria-label="Choose promotion piece"
          className="absolute inset-0 z-30 flex items-center justify-center rounded-[22px] bg-[#0a0e0c]/75 backdrop-blur-xs"
        >
          <div className="kyoto-surface flex flex-col items-center gap-3 p-4 shadow-2xl">
            <div className="text-xs font-medium text-[#a8b5ac]">
              Promote
            </div>
            <div className="flex gap-2">
              {PROMO_PIECES.map((p) => (
                <button
                  key={p.type}
                  type="button"
                  aria-label={`Promote to ${p.label}`}
                  title={p.label}
                  onClick={() => {
                    const { from, to } = pendingPromo;
                    setPendingPromo(null);
                    onMove?.(from, to, p.type);
                  }}
                  className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[#212c26] text-2xl text-[#e8ece6] transition hover:bg-[#7fb069] hover:text-[#111614] cursor-pointer"
                >
                  {pendingPromo.color === 'w' ? p.whiteGlyph : p.blackGlyph}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={cancelPromotion}
              className="rounded-full px-3 py-1 text-xs text-[#a8b5ac] transition hover:text-[#e8ece6] cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
