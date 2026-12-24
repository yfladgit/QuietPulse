export type HistoryRange = "24h" | "7d" | "30d" | "90d";

interface HistoryCacheEntry {
  expiresAtMs: number;
  payload: Record<string, unknown>;
}

export const HISTORY_CACHE_MAX_ENTRIES = 128;
export const HISTORY_CACHE_EMPTY_TTL_MS = 10_000;
export const HISTORY_CACHE_TTL_MS: Record<HistoryRange, number> = {
  "24h": 60_000,
  "7d": 5 * 60_000,
  "30d": 5 * 60_000,
  "90d": 5 * 60_000,
};

const historyIsolateCache = new Map<string, HistoryCacheEntry>();

export function invalidateAllHistoryCache(): void {
  historyIsolateCache.clear();
}

export function resetHistoryCacheForTest(): void {
  historyIsolateCache.clear();
}

export function invalidateServerHistoryCache(serverId: string): void {
  const prefix = `${serverId}:`;
  for (const key of historyIsolateCache.keys()) {
    if (key.startsWith(prefix)) {
      historyIsolateCache.delete(key);
    }
  }
}

export function getCachedHistoryPayload(
  key: string,
  nowMs: number
): Record<string, unknown> | null {
  const hit = historyIsolateCache.get(key);
  if (!hit) return null;
  if (nowMs >= hit.expiresAtMs) {
    historyIsolateCache.delete(key);
    return null;
  }
  return hit.payload;
}

export function setCachedHistoryPayload(
  key: string,
  payload: Record<string, unknown>,
  ttlMs: number,
  nowMs: number
): void {
  // Refresh LRU order & prevent evicting unrelated entries when overwriting an existing key at capacity
  historyIsolateCache.delete(key);
  if (historyIsolateCache.size >= HISTORY_CACHE_MAX_ENTRIES) {
    for (const [k, v] of historyIsolateCache) {
      if (nowMs >= v.expiresAtMs) {
        historyIsolateCache.delete(k);
      }
    }
    while (historyIsolateCache.size >= HISTORY_CACHE_MAX_ENTRIES) {
      const oldest = historyIsolateCache.keys().next().value;
      if (oldest === undefined) break;
      historyIsolateCache.delete(oldest);
    }
  }
  historyIsolateCache.set(key, { expiresAtMs: nowMs + ttlMs, payload });
}
