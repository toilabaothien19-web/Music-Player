/**
 * Shared source filter state for Home and Library ("All sources", a specific
 * active server key, or "local" for on-device/downloaded items).
 */
import { create } from 'zustand';

interface SourceFilterState {
  /** 'all' | 'local' | <serverProfileKey> */
  source: string;
  setSource: (source: string) => void;
}

export const useSourceFilter = create<SourceFilterState>((set) => ({
  source: 'all',
  setSource: (source) => set({ source }),
}));

/**
 * Checks whether an item belongs to the selected source filter.
 */
export function matchesSourceFilter(
  item: { _serverKey?: string; localUri?: string; availableOffline?: boolean } | null | undefined,
  source: string,
  primaryServerKey: string,
): boolean {
  if (!item || source === 'all') return true;
  if (source === 'local') return !!item.localUri || item.availableOffline === true;
  const itemKey = item._serverKey ?? primaryServerKey;
  return itemKey === source;
}
