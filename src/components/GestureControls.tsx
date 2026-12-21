import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, GripVertical } from 'lucide-react';
import { sfx } from '../engine/soundHaptics';
import { useSwipe } from '../hooks/useGestures';

interface HoldButtonProps {
  label: string;
  onConfirm: () => void;
  durationMs?: number;
  tone?: 'danger' | 'neutral';
  disabled?: boolean;
  className?: string;
}

export const HoldButton: React.FC<HoldButtonProps> = ({
  label,
  onConfirm,
  durationMs = 650,
  tone = 'danger',
  disabled = false,
  className = '',
}) => {
  const [progress, setProgress] = useState(0);
  const rafRef = useRef<number | null>(null);
  const startRef = useRef<number | null>(null);
  const firedRef = useRef(false);

  const stop = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    startRef.current = null;
    setProgress(0);
  };

  useEffect(() => stop, []);

  const startHold = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (disabled) return;
    firedRef.current = false;
    startRef.current = performance.now();
    sfx.vibrate(8);

    const tick = (now: number) => {
      if (startRef.current === null) return;
      const pct = Math.min(1, (now - startRef.current) / durationMs);
      setProgress(pct);
      if (pct >= 1 && !firedRef.current) {
        firedRef.current = true;
        stop();
        sfx.play('holdConfirm');
        onConfirm();
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  const fillClass = tone === 'danger' ? 'bg-[#d96b52]/35' : 'bg-[#7fb069]/30';
  const textClass = tone === 'danger' ? 'text-[#f08c75]' : 'text-[#c5d1c9]';

  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      onPointerDown={startHold}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !disabled) {
          e.preventDefault();
          onConfirm();
        }
      }}
      className={`relative select-none overflow-hidden rounded-full bg-[#212c26] px-4 py-2 text-xs font-medium transition hover:bg-[#2a3730] ${
        disabled ? 'opacity-40 pointer-events-none' : 'cursor-pointer'
      } ${textClass} ${className}`}
    >
      <div
        className={`pointer-events-none absolute inset-y-0 left-0 ${fillClass} transition-none`}
        style={{ width: `${progress * 100}%` }}
      />
      <span className="relative z-10">{label}</span>
    </div>
  );
};

interface SwipeVerdictRailProps {
  onSound: () => void;
  onRefute: () => void;
  disabled?: boolean;
}

export const SwipeVerdictRail: React.FC<SwipeVerdictRailProps> = ({
  onSound,
  onRefute,
  disabled = false,
}) => {
  const { dragX, bind } = useSwipe({
    onSwipeLeft: () => {
      sfx.play('swipe');
      onRefute();
    },
    onSwipeRight: () => {
      sfx.play('swipe');
      onSound();
    },
    threshold: 52,
    disabled,
  });

  const leftIntensity = Math.min(1, Math.max(0, -dragX / 72));
  const rightIntensity = Math.min(1, Math.max(0, dragX / 72));

  return (
    <div
      {...bind}
      onPointerDown={(e) => {
        e.stopPropagation();
        bind.onPointerDown(e);
      }}
      onPointerUp={(e) => {
        e.stopPropagation();
        bind.onPointerUp(e);
      }}
      role="group"
      aria-label="Judge move: Trap or Real"
      tabIndex={disabled ? -1 : 0}
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          sfx.play('swipe');
          onRefute();
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          sfx.play('swipe');
          onSound();
        }
      }}
      className="swipe-surface relative flex w-full items-center gap-2 rounded-2xl bg-[#111614] p-1.5 cursor-grab active:cursor-grabbing focus:outline-none focus:ring-2 focus:ring-[#7fb069]/50"
    >
      <button
        type="button"
        disabled={disabled}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => {
          if (disabled) return;
          sfx.play('swipe');
          onRefute();
        }}
        className="flex h-11 flex-1 items-center justify-center gap-1 rounded-xl bg-[#d96b52] text-sm font-semibold text-[#111614] transition hover:brightness-105 cursor-pointer disabled:opacity-40"
        style={{ opacity: 0.9 + leftIntensity * 0.1 }}
      >
        <ChevronLeft className="h-4 w-4" />
        Trap
      </button>

      <div
        className="flex h-11 w-7 shrink-0 items-center justify-center text-[#85948b]"
        title="Swipe left for Trap, right for Real"
        style={{ transform: `translateX(${dragX * 0.35}px)` }}
      >
        <GripVertical className="h-4 w-4" />
      </div>

      <button
        type="button"
        disabled={disabled}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => {
          if (disabled) return;
          sfx.play('swipe');
          onSound();
        }}
        className="flex h-11 flex-1 items-center justify-center gap-1 rounded-xl bg-[#7fb069] text-sm font-semibold text-[#111614] transition hover:brightness-105 cursor-pointer disabled:opacity-40"
        style={{ opacity: 0.9 + rightIntensity * 0.1 }}
      >
        Real
        <ChevronRight className="h-4 w-4" />
      </button>
    </div>
  );
};

interface SwipeNextPillProps {
  label?: string;
  onNext: () => void;
  disabled?: boolean;
}

function isTouchPrimaryDevice(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(pointer: coarse)').matches;
}

export const SwipeNextPill: React.FC<SwipeNextPillProps> = ({
  label,
  onNext,
  disabled = false,
}) => {
  const swipedRef = useRef(false);
  const touchPrimary = isTouchPrimaryDevice();
  const displayLabel = label ?? (touchPrimary ? 'Swipe or tap next' : 'Next');

  const triggerNext = () => {
    if (disabled) return;
    sfx.play('swipe');
    onNext();
  };

  const { dragX, bind } = useSwipe({
    onSwipeLeft: () => {
      swipedRef.current = true;
      triggerNext();
    },
    threshold: 44,
    disabled,
  });

  return (
    <div
      {...bind}
      onPointerDown={(e) => {
        swipedRef.current = false;
        e.stopPropagation();
        bind.onPointerDown(e);
      }}
      role="button"
      tabIndex={disabled ? -1 : 0}
      onClick={() => {
        if (swipedRef.current) {
          swipedRef.current = false;
          return;
        }
        triggerNext();
      }}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !disabled) {
          e.preventDefault();
          triggerNext();
        }
      }}
      className={`swipe-surface flex h-10 w-full items-center justify-center gap-1.5 rounded-full bg-[#212c26] text-xs font-semibold text-[#e8ece6] transition hover:bg-[#2a3730] focus:outline-none focus:ring-2 focus:ring-[#7fb069]/50 ${
        disabled ? 'opacity-35 pointer-events-none' : 'cursor-pointer active:cursor-grabbing'
      }`}
      style={{ transform: dragX < 0 ? `translateX(${dragX * 0.35}px)` : undefined }}
    >
      {touchPrimary && <ChevronLeft className="h-3.5 w-3.5 text-[#7fb069]" />}
      <span>{displayLabel}</span>
      {!touchPrimary && <ChevronRight className="h-3.5 w-3.5 text-[#7fb069]" />}
    </div>
  );
};
