import { useCallback, useEffect, useRef, useState } from 'react';
import { BUILD_INFO } from '../generated/buildInfo';
import { sfx } from '../engine/soundHaptics';

export interface RemoteBuildInfo {
  buildId: string;
  commit: string;
  message?: string;
  builtAt?: string;
}

const POLL_INTERVAL_MS = 45_000;

export function useBuildUpdate() {
  const [update, setUpdate] = useState<RemoteBuildInfo | null>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('previewUpdate') === '1') {
        return {
          buildId: 'preview-next',
          commit: 'new',
          message: 'Fresh build ready to load',
        };
      }
    }
    return null;
  });
  const [refreshing, setRefreshing] = useState(false);
  const dismissedIdRef = useRef<string | null>(null);

  // Strip cache-busting ?v=... after a refresh so the URL stays clean
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (url.searchParams.has('v')) {
      url.searchParams.delete('v');
      window.history.replaceState(null, '', url.toString());
    }
  }, []);

  const checkForUpdate = useCallback(async () => {
    if (typeof window === 'undefined' || navigator.onLine === false) return;
    try {
      const manifestUrl = new URL(`${import.meta.env.BASE_URL}version.json`, window.location.href);
      manifestUrl.searchParams.set('t', String(Date.now()));
      const res = await fetch(manifestUrl.toString(), {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache' },
      });
      if (!res.ok) return;
      const data = (await res.json()) as Partial<RemoteBuildInfo>;
      if (!data.buildId || typeof data.buildId !== 'string') return;

      if (data.buildId !== BUILD_INFO.buildId && data.buildId !== dismissedIdRef.current) {
        setUpdate({
          buildId: data.buildId,
          commit: data.commit || data.buildId.slice(0, 7),
          message: data.message,
          builtAt: data.builtAt,
        });
      }
    } catch {
      // Offline or transient network error — ignore quietly
    }
  }, []);

  useEffect(() => {
    const initialTimer = window.setTimeout(() => {
      checkForUpdate();
    }, 3500);

    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        checkForUpdate();
      }
    }, POLL_INTERVAL_MS);

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        checkForUpdate();
      }
    };

    const onFocus = () => {
      checkForUpdate();
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);

    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
    };
  }, [checkForUpdate]);

  const applyUpdate = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    sfx.play('toggle');

    try {
      if ('caches' in window) {
        const keys = await window.caches.keys();
        await Promise.all(
          keys
            .filter((k) => !k.startsWith('elo-go-upp-maia'))
            .map((k) => window.caches.delete(k))
        );
      }
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) {
          await reg.update().catch(() => undefined);
          reg.waiting?.postMessage({ type: 'SKIP_WAITING' });
        }
      }
    } catch {
      // Ignore storage access errors
    }

    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.delete('previewUpdate');
    nextUrl.searchParams.set('v', update?.buildId ?? String(Date.now()));
    window.location.replace(nextUrl.toString());
  }, [refreshing, update?.buildId]);

  const dismiss = useCallback(() => {
    sfx.play('toggle');
    if (update?.buildId) {
      dismissedIdRef.current = update.buildId;
    }
    setUpdate(null);
  }, [update?.buildId]);

  return {
    update,
    refreshing,
    applyUpdate,
    dismiss,
    currentCommit: BUILD_INFO.commit,
  };
}
