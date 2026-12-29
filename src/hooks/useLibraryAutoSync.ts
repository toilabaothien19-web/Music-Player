/**
 * Incremental library mirror sync that never blocks startup or playback.
 * Home already draws from the local database; this only refreshes it.
 */
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { useAuthStore } from '@/store/auth';
import { useLibraryMirror } from '@/store/libraryMirror';
import { useNetworkType } from '@/store/networkType';

const LAUNCH_DELAY_MS = 2000;
const STALE_MS = 15 * 60 * 1000;

export function useLibraryAutoSync(): void {
  const identity = useAuthStore((s) =>
    s.auth && !s.offline ? `${s.auth.serverUrl}|${s.auth.username}` : '',
  );
  useEffect(() => {
    if (!identity) return;
    const run = (ifOlderThanMs?: number) => {
      if (!useNetworkType.getState().connected) return;
      void useLibraryMirror.getState().syncAllActiveServers(
        ifOlderThanMs != null ? { ifOlderThanMs } : undefined,
      );
    };
    const first = setTimeout(() => run(), LAUNCH_DELAY_MS);
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') run(STALE_MS);
    });
    return () => {
      clearTimeout(first);
      sub.remove();
    };
  }, [identity]);
}
