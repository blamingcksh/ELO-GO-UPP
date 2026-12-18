import React, { useEffect, useRef, useState } from 'react';
import { Chess, type Square } from 'chess.js';
import { Chessground } from 'chessground';
import type { Api } from 'chessground/api';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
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
}

function computeDests(fen: string): Map<Key, Key[]> {
  const dests = new Map<Key, Key[]>();
  try {
    const chess = new Chess(fen);
    const moves = chess.moves({ verbose: true });
    for (const m of moves) {
      const from = m.from as Key;
      const list = dests.get(from) ?? [];
      list.push(m.to as Key);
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
  shapes = [],
  highlightedSquares = [],
  fogMode = 'none',
  onMove,
  onSquareClick,
  sizeClass = 'w-full max-w-[520px]',
}) => {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const boardRef = useRef<HTMLDivElement | null>(null);
  const apiRef = useRef<Api | null>(null);

  const [pendingPromo, setPendingPromo] = useState<{ from: string; to: string; color: Color } | null>(null);

  // Keep latest callbacks in refs so chessground listeners never go stale
  const onMoveRef = useRef(onMove);
  const onSquareClickRef = useRef(onSquareClick);
  const modeRef = useRef(mode);
  const fenRef = useRef(fen);

  onMoveRef.current = onMove;
  onSquareClickRef.current = onSquareClick;
  modeRef.current = mode;
  fenRef.current = fen;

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

    const ro = new ResizeObserver(() => {
      api.redrawAll();
    });
    if (wrapperRef.current) ro.observe(wrapperRef.current);

    return () => {
      ro.disconnect();
      api.destroy();
      apiRef.current = null;
    };
  }, []);

  useEffect(() => {
    setPendingPromo(null);
  }, [fen, mode]);

  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;

    let turn: 'white' | 'black' = 'white';
    let inCheck: boolean = false;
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

    const highlightShapes: DrawShape[] = highlightedSquares.map((sq) => ({
      orig: sq as Key,
      brush: 'green',
    }));

    if (mode !== 'play') {
      api.cancelMove();
      api.selectSquare(null);
    }

    api.set({
      fen,
      orientation: orientation === 'w' ? 'white' : 'black',
      turnColor: turn,
      check: inCheck,
      lastMove,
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
            if (modeRef.current !== 'play') return;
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
      drawable: {
        enabled: false,
        visible: true,
        autoShapes: [...shapes, ...highlightShapes],
      },
    });
  }, [fen, orientation, mode, interactiveColor, lastMove, shapes, highlightedSquares]);

  const fogClass =
    fogMode === 'blind' ? 'fog-blind' : fogMode === 'ghost' ? 'fog-ghost' : '';
  const modeClass = mode === 'viewOnly' ? 'cg-view-only' : '';

  return (
    <div
      ref={wrapperRef}
      className={`relative aspect-square ${sizeClass} select-none rounded-md border border-[#c8a15a]/30 bg-gradient-to-b from-[#261b13] to-[#17100b] p-2 shadow-[0_28px_70px_rgba(0,0,0,0.8),inset_0_1px_0_rgba(234,224,206,0.08)]`}
    >
      <div className={`relative h-full w-full overflow-hidden rounded-[3px] ring-1 ring-[#c8a15a]/25 ${fogClass} ${modeClass}`}>
        <div
          ref={boardRef}
          className="crucible-board h-full w-full"
        />
      </div>

      {fogMode !== 'none' && (
        <div className="pointer-events-none absolute top-3.5 right-3.5 rounded-sm border border-[#c8a15a]/35 bg-[#140f0b]/85 px-2 py-0.5 font-mono text-[10px] tracking-[0.14em] text-[#dfbe7a] backdrop-blur-xs">
          {fogMode === 'blind' ? 'BLIND' : 'VEIL'}
        </div>
      )}

      {pendingPromo && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-[#120e0b]/80 backdrop-blur-xs">
          <div className="flex gap-2 rounded border border-[#c8a15a]/35 bg-[#1b1511] p-3 shadow-2xl">
            {(['q', 'r', 'b', 'n'] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => {
                  const { from, to } = pendingPromo;
                  setPendingPromo(null);
                  onMove?.(from, to, p);
                }}
                className="flex h-12 w-12 items-center justify-center rounded-sm border border-[#c8a15a]/20 bg-[#241c16] font-serif text-xl font-bold uppercase text-[#eae0ce] transition hover:border-[#c8a15a] hover:bg-[#c8a15a]/15 hover:text-[#dfbe7a] cursor-pointer"
              >
                {p}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
