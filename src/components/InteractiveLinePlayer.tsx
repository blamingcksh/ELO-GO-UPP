import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Move } from 'chess.js';
import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw } from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { formatMove, useNotationStyle } from '../engine/notation';
import { applyUciMove } from '../engine/physics';
import { playChessMoveSound, sfx } from '../engine/soundHaptics';

export interface ReplayStep {
  index: number;
  fen: string;
  san: string | null;
  movePrefix?: string;
  lastMove?: [Key, Key];
  nextArrow?: DrawShape;
  move?: Move;
  inCheck: boolean;
  isCheckmate?: boolean;
}

interface InteractiveLinePlayerProps {
  baseFen: string;
  pvUci: string[];
  /** Step index to start at when mounted (default 0 = start position with arrow to move 1) */
  initialStep?: number;
  label?: string;
  tone?: 'good' | 'danger' | 'brass';
  onStepChange: (step: ReplayStep) => void;
}

export function buildReplaySteps(baseFen: string, pvUci: string[]): ReplayStep[] {
  const steps: ReplayStep[] = [];
  const chess = new Chess(baseFen);

  const firstUci = pvUci[0];
  steps.push({
    index: 0,
    fen: chess.fen(),
    san: null,
    lastMove: undefined,
    nextArrow:
      firstUci && firstUci.length >= 4
        ? {
            orig: firstUci.slice(0, 2) as Key,
            dest: firstUci.slice(2, 4) as Key,
            brush: 'green',
          }
        : undefined,
    inCheck: chess.inCheck(),
  });

  for (let i = 0; i < pvUci.length; i++) {
    const uci = pvUci[i];
    const moveNum = chess.moveNumber();
    const mv = applyUciMove(chess, uci);
    if (!mv) break;
    const upcoming = pvUci[i + 1];
    const movePrefix = mv.color === 'w' ? `${moveNum}.` : i === 0 ? `${moveNum}...` : '';
    steps.push({
      index: i + 1,
      fen: chess.fen(),
      san: mv.san,
      movePrefix,
      lastMove: [mv.from as Key, mv.to as Key],
      nextArrow:
        upcoming && upcoming.length >= 4
          ? {
              orig: upcoming.slice(0, 2) as Key,
              dest: upcoming.slice(2, 4) as Key,
              brush: 'green',
            }
          : undefined,
      move: mv,
      inCheck: chess.inCheck(),
      isCheckmate: chess.isCheckmate(),
    });
  }

  return steps;
}

export const InteractiveLinePlayer: React.FC<InteractiveLinePlayerProps> = ({
  baseFen,
  pvUci,
  initialStep = 0,
  label = 'Best Line',
  tone = 'good',
  onStepChange,
}) => {
  const steps = useMemo(() => buildReplaySteps(baseFen, pvUci), [baseFen, pvUci.join(',')]);
  const notationStyle = useNotationStyle();
  const clampedInit = Math.min(Math.max(0, initialStep), Math.max(0, steps.length - 1));
  const [stepIdx, setStepIdx] = useState(clampedInit);
  const [playing, setPlaying] = useState(false);
  const onStepChangeRef = useRef(onStepChange);
  onStepChangeRef.current = onStepChange;

  // Sync when base position or PV changes
  useEffect(() => {
    const start = Math.min(Math.max(0, initialStep), Math.max(0, steps.length - 1));
    setStepIdx(start);
    setPlaying(false);
    if (steps[start]) {
      onStepChangeRef.current(steps[start]);
    }
  }, [baseFen, pvUci.join(',')]);

  const jumpTo = (nextIdx: number, withSound = true) => {
    const clamped = Math.min(Math.max(0, nextIdx), steps.length - 1);
    const step = steps[clamped];
    if (!step) return;
    if (withSound && clamped > stepIdx && step.move) {
      playChessMoveSound(step.move, step.inCheck);
    } else if (withSound && clamped !== stepIdx) {
      sfx.play('toggle');
    }
    setStepIdx(clamped);
    onStepChangeRef.current(step);
  };

  // Auto-play timer
  useEffect(() => {
    if (!playing) return;
    if (stepIdx >= steps.length - 1) {
      setPlaying(false);
      return;
    }
    const id = window.setTimeout(() => {
      jumpTo(stepIdx + 1, true);
    }, 680);
    return () => window.clearTimeout(id);
  }, [playing, stepIdx, steps.length]);

  // Keyboard ArrowLeft / ArrowRight support
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setPlaying(false);
        jumpTo(stepIdx - 1, true);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setPlaying(false);
        jumpTo(stepIdx + 1, true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [stepIdx, steps]);

  if (steps.length <= 1) return null;

  const labelColor =
    tone === 'danger'
      ? 'text-[#e58982]'
      : tone === 'brass'
        ? 'text-[#dfbe7a]'
        : 'text-[#88c29d]';

  return (
    <div
      className="salon-inset space-y-2.5 rounded-sm p-3"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {/* Top Bar: Label + Live Step Controls */}
      <div className="flex items-center justify-between gap-2">
        <span className={`text-xs font-medium ${labelColor}`}>{label}</span>

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={stepIdx === 0}
            onClick={() => {
              setPlaying(false);
              jumpTo(0, true);
            }}
            title="Start of line"
            aria-label="Reset line"
            className="flex h-7 w-7 items-center justify-center rounded-sm border border-[#c8a15a]/18 bg-[#1b1511] text-[#b7a690] transition hover:border-[#c8a15a]/50 hover:text-[#f4ead8] disabled:opacity-30 cursor-pointer"
          >
            <RotateCcw className="h-3 w-3" />
          </button>
          <button
            type="button"
            disabled={stepIdx === 0}
            onClick={() => {
              setPlaying(false);
              jumpTo(stepIdx - 1, true);
            }}
            title="Previous move"
            aria-label="Previous move"
            className="flex h-7 w-7 items-center justify-center rounded-sm border border-[#c8a15a]/18 bg-[#1b1511] text-[#b7a690] transition hover:border-[#c8a15a]/50 hover:text-[#f4ead8] disabled:opacity-30 cursor-pointer"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              if (playing) {
                setPlaying(false);
              } else {
                if (stepIdx >= steps.length - 1) {
                  jumpTo(0, false);
                }
                setPlaying(true);
              }
            }}
            title={playing ? 'Pause' : 'Play line'}
            aria-label={playing ? 'Pause line' : 'Play line'}
            className="flex h-7 w-7 items-center justify-center rounded-sm border border-[#c8a15a]/35 bg-[#241c16] text-[#dfbe7a] transition hover:border-[#c8a15a] cursor-pointer"
          >
            {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
          </button>
          <button
            type="button"
            disabled={stepIdx >= steps.length - 1}
            onClick={() => {
              setPlaying(false);
              jumpTo(stepIdx + 1, true);
            }}
            title="Next move"
            aria-label="Next move"
            className="flex h-7 w-7 items-center justify-center rounded-sm border border-[#c8a15a]/18 bg-[#1b1511] text-[#b7a690] transition hover:border-[#c8a15a]/50 hover:text-[#f4ead8] disabled:opacity-30 cursor-pointer"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Clickable Move Strip */}
      <div className="flex flex-wrap gap-1.5">
        {steps.slice(1).map((st) => {
          const active = st.index === stepIdx;
          return (
            <button
              key={st.index}
              type="button"
              onClick={() => {
                setPlaying(false);
                jumpTo(st.index, true);
              }}
              className={`whitespace-nowrap rounded-xs border px-2 py-1 font-mono text-xs transition cursor-pointer ${
                active
                  ? 'border-[#c8a15a] bg-[#c8a15a]/20 text-[#f7efe0] font-semibold'
                  : 'border-[#c8a15a]/12 bg-[#16110d] text-[#b7a690] hover:border-[#c8a15a]/40 hover:text-[#f4ead8]'
              }`}
            >
              {st.movePrefix && <span className="mr-1 text-[#756756]">{st.movePrefix}</span>}
              {st.move
                ? formatMove(st.move, {
                    style: notationStyle,
                    inCheck: st.inCheck,
                    isCheckmate: st.isCheckmate,
                  })
                : st.san}
            </button>
          );
        })}
      </div>
    </div>
  );
};
