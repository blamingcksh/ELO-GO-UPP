import { useSyncExternalStore } from 'react';

export type BoardTheme = 'bamboo' | 'green';

const STORAGE_KEY = 'elo_go_upp_board_theme';

class BoardThemeStore {
  private theme: BoardTheme = 'bamboo';
  private listeners = new Set<() => void>();

  constructor() {
    try {
      if (typeof localStorage !== 'undefined') {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (saved === 'bamboo' || saved === 'green') {
          this.theme = saved;
        }
      }
    } catch {
      // Ignore storage access failures (private browsing / node tests)
    }
  }

  getTheme(): BoardTheme {
    return this.theme;
  }

  setTheme(next: BoardTheme): void {
    if (this.theme === next) return;
    this.theme = next;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, next);
      }
    } catch {
      // Ignore storage failures
    }
    for (const cb of this.listeners) cb();
  }

  toggleTheme(): BoardTheme {
    const next: BoardTheme = this.theme === 'bamboo' ? 'green' : 'bamboo';
    this.setTheme(next);
    return next;
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }
}

export const boardTheme = new BoardThemeStore();

export function useBoardTheme(): BoardTheme {
  return useSyncExternalStore(
    (cb) => boardTheme.subscribe(cb),
    () => boardTheme.getTheme(),
    () => 'bamboo'
  );
}
