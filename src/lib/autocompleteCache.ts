import { ipc } from "../api/client";

export interface CachedTableColumns {
  columns: string[];
  fetchedAt: number;
  lastAccessedAt: number;
}

/** How long column-completion hints stay fresh (5 minutes). */
export const AUTOCOMPLETE_CACHE_TTL_MS = 5 * 60 * 1000;
/** Hard cap on cached tables, keeping memory bounded across many databases. */
export const AUTOCOMPLETE_CACHE_MAX_ENTRIES = 500;
/** Maximum tables fetched by a schema prewarm pass. */
export const AUTOCOMPLETE_PREWARM_LIMIT = 20;
/** Maximum concurrent get_table_structure IPC requests. */
export const AUTOCOMPLETE_CONCURRENCY = 2;

interface CacheEntry extends CachedTableColumns {
  connectionId: string;
  schema: string;
  table: string;
}

const entries = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<string[] | null>>();
/** Bumped on disconnect/clear so late IPC results cannot repopulate cleared caches. */
let cacheGeneration = 0;

export function autocompleteCacheKey(connectionId: string, schema: string, table: string): string {
  return `${connectionId}::${schema}::${table}`;
}

function evictExpired(now = Date.now()): void {
  for (const [key, entry] of entries) {
    if (now - entry.fetchedAt > AUTOCOMPLETE_CACHE_TTL_MS) entries.delete(key);
  }
}

function evictOverflow(): void {
  while (entries.size > AUTOCOMPLETE_CACHE_MAX_ENTRIES) {
    let oldestKey: string | null = null;
    let oldestAccess = Number.POSITIVE_INFINITY;
    for (const [key, entry] of entries) {
      if (entry.lastAccessedAt < oldestAccess) {
        oldestAccess = entry.lastAccessedAt;
        oldestKey = key;
      }
    }
    if (oldestKey === null) break;
    entries.delete(oldestKey);
  }
}

export function getCachedTableColumns(
  connectionId: string,
  schema: string,
  table: string,
  now = Date.now(),
): string[] | null {
  const key = autocompleteCacheKey(connectionId, schema, table);
  const entry = entries.get(key);
  if (!entry) return null;
  if (now - entry.fetchedAt > AUTOCOMPLETE_CACHE_TTL_MS) {
    entries.delete(key);
    return null;
  }
  entry.lastAccessedAt = now;
  return entry.columns;
}

export function putCachedTableColumns(
  connectionId: string,
  schema: string,
  table: string,
  columns: string[],
  now = Date.now(),
): void {
  evictExpired(now);
  entries.set(autocompleteCacheKey(connectionId, schema, table), {
    connectionId,
    schema,
    table,
    columns,
    fetchedAt: now,
    lastAccessedAt: now,
  });
  evictOverflow();
}

/**
 * Loads table columns through a process-wide single-flight cache.
 *
 * A second query tab (or the same tab after switching databases) reuses the
 * cached list instead of re-running several INFORMATION_SCHEMA queries through
 * `get_table_structure`. Failed lookups are deliberately not cached so the
 * next interaction can retry.
 */
export function loadTableColumns(
  connectionId: string,
  schema: string,
  table: string,
  isCancelled?: () => boolean,
): Promise<string[] | null> {
  const cached = getCachedTableColumns(connectionId, schema, table);
  if (cached) return Promise.resolve(cached);
  const key = autocompleteCacheKey(connectionId, schema, table);
  const pending = inFlight.get(key);
  if (pending) return pending;
  if (isCancelled?.()) return Promise.resolve(null);

  const generation = cacheGeneration;
  const request = ipc
    .getTableStructure({ connectionId, schema, table })
    .then((structure) => {
      if (isCancelled?.() || generation !== cacheGeneration) return null;
      const columns = structure.columns.map((column) => column.name);
      putCachedTableColumns(connectionId, schema, table, columns);
      return columns;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlight.get(key) === request) inFlight.delete(key);
    });
  inFlight.set(key, request);
  return request;
}

/**
 * Clears hints for a disconnected/deleted connection. Mutating operations can
 * also clear a single schema/table when the structure changes.
 */
export function clearAutocompleteCache(connectionId?: string, schema?: string): void {
  cacheGeneration += 1;
  for (const [key, entry] of entries) {
    if (connectionId && entry.connectionId !== connectionId) continue;
    if (schema !== undefined && entry.schema !== schema) continue;
    entries.delete(key);
  }
  if (connectionId) {
    for (const key of Array.from(inFlight.keys())) {
      if (key.startsWith(`${connectionId}::`)) inFlight.delete(key);
    }
  }
}

export function clearAllAutocompleteCache(): void {
  cacheGeneration += 1;
  entries.clear();
  inFlight.clear();
}

/** Test/diagnostic helper; not used by production rendering paths. */
export function getAutocompleteCacheStats(): { entries: number; inFlight: number } {
  evictExpired();
  return { entries: entries.size, inFlight: inFlight.size };
}
