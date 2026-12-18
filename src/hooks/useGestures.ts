import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

export interface SwipeOptions {
  onSwipeLeft?: () => void;
  onSwipeRight?: () => void;
  onDoubleTap?: () => void;
  threshold?: number;
  disabled?: boolean;
}

export function useSwipe({
  onSwipeLeft,
  onSwipeRight,
  onDoubleTap,
  threshold = 56,
  disabled = false,
}: SwipeOptions) {
  const startX = useRef<number | null>(null);
  const startY = useRef<number | null>(null);
  const lastTap = useRef<number>(0);
  const isDragging = useRef(false);
  const [dragX, setDragX] = useState(0);

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (disabled) return;
    const target = e.target as HTMLElement | null;
    const interactive = target?.closest('input, textarea, select, button, [role="button"]');
    if (interactive && interactive !== e.currentTarget) {
      return;
    }
    startX.current = e.clientX;
    startY.current = e.clientY;
    isDragging.current = true;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    if (!isDragging.current || startX.current === null || startY.current === null) return;
    const dx = e.clientX - startX.current;
    const dy = e.clientY - startY.current;
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 8) {
      setDragX(Math.max(-110, Math.min(110, dx)));
    }
  };

  const finish = (e: ReactPointerEvent<HTMLElement>) => {
    if (!isDragging.current || startX.current === null) return;
    const dx = e.clientX - startX.current;
    isDragging.current = false;
    startX.current = null;
    startY.current = null;
    setDragX(0);

    if (dx <= -threshold && onSwipeLeft) {
      onSwipeLeft();
      return;
    }
    if (dx >= threshold && onSwipeRight) {
      onSwipeRight();
      return;
    }

    if (Math.abs(dx) < 10 && onDoubleTap) {
      const now = Date.now();
      if (now - lastTap.current < 280) {
        lastTap.current = 0;
        onDoubleTap();
      } else {
        lastTap.current = now;
      }
    }
  };

  return {
    dragX,
    bind: {
      onPointerDown,
      onPointerMove,
      onPointerUp: finish,
      onPointerCancel: () => {
        isDragging.current = false;
        startX.current = null;
        setDragX(0);
      },
    },
  };
}
