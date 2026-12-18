import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

export interface SwipeOptions {
  onSwipeLeft?: () => void;
  onSwipeRight?: () => void;
  threshold?: number;
  disabled?: boolean;
}

export function useSwipe({
  onSwipeLeft,
  onSwipeRight,
  threshold = 56,
  disabled = false,
}: SwipeOptions) {
  const startX = useRef<number | null>(null);
  const startY = useRef<number | null>(null);
  const isDragging = useRef(false);
  const [dragX, setDragX] = useState(0);

  const resetPointer = (el: HTMLElement | null, pointerId?: number) => {
    isDragging.current = false;
    startX.current = null;
    startY.current = null;
    setDragX(0);
    if (el && pointerId !== undefined) {
      try {
        if (el.hasPointerCapture?.(pointerId)) {
          el.releasePointerCapture(pointerId);
        }
      } catch {
        // ignore pointer capture cleanup errors
      }
    }
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (disabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    const interactive = target?.closest('input, textarea, select, button, [role="button"]');
    if (interactive && interactive !== e.currentTarget) {
      return;
    }
    startX.current = e.clientX;
    startY.current = e.clientY;
    isDragging.current = true;
    try {
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    } catch {
      // ignore unsupported capture
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    if (!isDragging.current || startX.current === null || startY.current === null) return;
    const dx = e.clientX - startX.current;
    const dy = e.clientY - startY.current;
    if (Math.abs(dx) > Math.abs(dy) * 1.25 && Math.abs(dx) > 8) {
      setDragX(Math.max(-110, Math.min(110, dx)));
    }
  };

  const finish = (e: ReactPointerEvent<HTMLElement>) => {
    if (!isDragging.current || startX.current === null || startY.current === null) return;
    const dx = e.clientX - startX.current;
    const dy = e.clientY - startY.current;
    resetPointer(e.currentTarget, e.pointerId);

    // Require clear horizontal dominance so vertical/diagonal scroll never triggers swipe
    if (Math.abs(dx) <= Math.abs(dy) * 1.25) return;

    if (dx <= -threshold && onSwipeLeft) {
      onSwipeLeft();
    } else if (dx >= threshold && onSwipeRight) {
      onSwipeRight();
    }
  };

  return {
    dragX,
    bind: {
      onPointerDown,
      onPointerMove,
      onPointerUp: finish,
      onPointerCancel: (e: ReactPointerEvent<HTMLElement>) =>
        resetPointer(e.currentTarget, e.pointerId),
    },
  };
}
