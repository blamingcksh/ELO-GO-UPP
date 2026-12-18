import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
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

  const fillClass = tone === 'danger' ? 'bg-[#a6342f]/45' : 'bg-[#c8a15a]/25';
  const textClass = tone === 'danger' ? 'text-[#d97770]' : 'text-[#d4c4ac]';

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
      className={`relative select-none overflow-hidden rounded-sm border border-[#c8a15a]/20 bg-[#140f0b]/70 px-3.5 py-1.5 text-xs tracking-wide transition hover:border-[#c8a15a]/40 ${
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
      className="swipe-surface relative flex h-12 w-full items-center justify-between overflow-hidden rounded-sm border border-[#c8a15a]/22 bg-[#140f0b]/75 px-3 transition-colors cursor-grab active:cursor-grabbing focus:border-[#c8a15a]/50 focus:outline-none"
      style={{
        backgroundColor:
          leftIntensity > 0.05
            ? `rgba(166, 52, 47, ${0.12 + leftIntensity * 0.28})`
            : rightIntensity > 0.05
              ? `rgba(76, 134, 98, ${0.12 + rightIntensity * 0.28})`
              : undefined,
      }}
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
        className="flex items-center gap-1 rounded-xs px-2 py-1 text-xs font-medium tracking-wide text-[#d97770] transition hover:bg-[#a6342f]/20 cursor-pointer"
        style={{ opacity: 0.72 + leftIntensity * 0.28 }}
      >
        <ChevronLeft className="h-3.5 w-3.5" />
        Trap
      </button>

      <div
        className="flex h-7 w-24 items-center justify-center rounded-sm border border-[#c8a15a]/35 bg-[#241c16] font-serif text-xs italic tracking-wider text-[#e9dfce] shadow-sm transition-transform duration-75"
        style={{ transform: `translateX(${dragX * 0.65}px)` }}
      >
        slide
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
        className="flex items-center gap-1 rounded-xs px-2 py-1 text-xs font-medium tracking-wide text-[#7ab68f] transition hover:bg-[#4c8662]/20 cursor-pointer"
        style={{ opacity: 0.72 + rightIntensity * 0.28 }}
      >
        Real
        <ChevronRight className="h-3.5 w-3.5" />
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
  const displayLabel = label ?? (touchPrimary ? 'Swipe left for next' : 'Next');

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
      className={`swipe-surface flex h-10 w-full items-center justify-center gap-1.5 rounded-sm border border-[#c8a15a]/25 bg-[#1e1712] text-xs font-medium tracking-wide text-[#d4c4ac] transition hover:border-[#c8a15a]/50 hover:text-[#f5ecdc] focus:border-[#c8a15a]/60 focus:outline-none ${
        disabled ? 'opacity-35 pointer-events-none' : 'cursor-pointer active:cursor-grabbing'
      }`}
      style={{ transform: dragX < 0 ? `translateX(${dragX * 0.35}px)` : undefined }}
    >
      {touchPrimary && <ChevronLeft className="h-3.5 w-3.5 text-[#c8a15a]" />}
      <span>{displayLabel}</span>
      {!touchPrimary && <ChevronRight className="h-3.5 w-3.5 text-[#c8a15a]" />}
    </div>
  );
};
