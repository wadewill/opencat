import { afterEach, describe, expect, it, vi } from "vitest";

import { ipc, resetIpcTransport, setMockIpcHandler } from "../api/client";
import { mockServer, resetMockServerState } from "../api/mockServer";
import {
  AUTOCOMPLETE_CACHE_MAX_ENTRIES,
  AUTOCOMPLETE_CACHE_TTL_MS,
  autocompleteCacheKey,
  clearAllAutocompleteCache,
  clearAutocompleteCache,
  getAutocompleteCacheStats,
  getCachedTableColumns,
  loadTableColumns,
  putCachedTableColumns,
} from "./autocompleteCache";

afterEach(() => {
  clearAllAutocompleteCache();
  resetIpcTransport();
  vi.restoreAllMocks();
});

function seed() {
  resetMockServerState();
  setMockIpcHandler((command, request) => mockServer(command, request));
}

describe("shared autocomplete column cache", () => {
  it("is keyed by connection, schema and table and deduplicates concurrent loads", async () => {
    seed();
    const spy = vi.spyOn(ipc, "getTableStructure");
    const [first, second] = await Promise.all([
      loadTableColumns("conn-local", "opencat_demo", "users"),
      loadTableColumns("conn-local", "opencat_demo", "users"),
    ]);
    expect(first).toBe(second);
    expect(first?.length).toBeGreaterThan(0);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(getCachedTableColumns("conn-local", "opencat_demo", "users")).toEqual(first);
    expect(getCachedTableColumns("conn-local", "opencat_demo", "orders")).toBeNull();
  });

  it("expires entries after TTL and evicts least-recently-used entries over capacity", () => {
    putCachedTableColumns("c", "db", "t", ["id"], 1_000);
    expect(getCachedTableColumns("c", "db", "t", 1_000 + AUTOCOMPLETE_CACHE_TTL_MS)).toEqual(["id"]);
    expect(getCachedTableColumns("c", "db", "t", 1_001 + AUTOCOMPLETE_CACHE_TTL_MS)).toBeNull();

    for (let index = 0; index < AUTOCOMPLETE_CACHE_MAX_ENTRIES + 10; index += 1) {
      putCachedTableColumns("c", "db", `large_${index}`, ["id"], 10_000 + index);
    }
    expect(getAutocompleteCacheStats().entries).toBeLessThanOrEqual(AUTOCOMPLETE_CACHE_MAX_ENTRIES);
    expect(getCachedTableColumns("c", "db", "large_0", 20_000)).toBeNull();
  });

  it("clears a disconnected connection without touching other connections", () => {
    putCachedTableColumns("c1", "db", "a", ["id"]);
    putCachedTableColumns("c2", "db", "a", ["id"]);
    clearAutocompleteCache("c1");
    expect(getCachedTableColumns("c1", "db", "a")).toBeNull();
    expect(getCachedTableColumns("c2", "db", "a")).toEqual(["id"]);
    expect(autocompleteCacheKey("c", "db", "a")).toBe("c::db::a");
  });
});
