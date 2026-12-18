import { beforeEach, describe, expect, it } from "vitest";

import { useTabStore } from "./useTabStore";

beforeEach(() => {
  useTabStore.setState({ tabs: [], activeTabId: null, pendingCloseTabId: null, pendingCloseOthersId: null });
});

describe("useTabStore dirty close guards", () => {
  it("requires confirmation when closing a dirty table-structure tab", () => {
    const keep = useTabStore.getState().openQuery({ connectionId: "c", database: "db", sql: "SELECT 1" });
    const structure = useTabStore.getState().openTableStructure({ connectionId: "c", database: "db", table: "users" });
    useTabStore.getState().markStructureDirty(structure, true, 2);
    expect(useTabStore.getState().tabs.find((tab) => tab.id === structure)).toMatchObject({ dirty: true, pendingOpCount: 2 });

    useTabStore.getState().requestCloseTab(structure);
    expect(useTabStore.getState().pendingCloseTabId).toBe(structure);
    expect(useTabStore.getState().tabs.some((tab) => tab.id === structure)).toBe(true);

    // Requesting close-others also prompts when another structure tab is dirty.
    useTabStore.getState().cancelCloseTab();
    useTabStore.getState().requestCloseOthers(keep);
    expect(useTabStore.getState().pendingCloseOthersId).toBe(keep);

    useTabStore.getState().confirmCloseOthers(keep);
    expect(useTabStore.getState().tabs.map((tab) => tab.id)).toEqual([keep]);
  });

  it("closes clean table-structure tabs immediately and clears only on discard/apply", () => {
    const structure = useTabStore.getState().openTableStructure({ connectionId: "c", database: "db", table: "users" });
    useTabStore.getState().requestCloseTab(structure);
    expect(useTabStore.getState().pendingCloseTabId).toBeNull();
    expect(useTabStore.getState().tabs).toHaveLength(0);

    const second = useTabStore.getState().openTableStructure({ connectionId: "c", database: "db", table: "orders" });
    useTabStore.getState().markStructureDirty(second, true, 3);
    useTabStore.getState().markStructureDirty(second, false, 0);
    expect(useTabStore.getState().tabs.find((tab) => tab.id === second)).toMatchObject({ dirty: false, pendingOpCount: 0 });
  });

  it("closes tabs scoped to a dropped database and repairs active tab selection", () => {
    const query = useTabStore.getState().openQuery({ connectionId: "c", database: "db_a", sql: "SELECT 1" });
    useTabStore.getState().openQuery({ connectionId: "c", database: "db_b", sql: "SELECT 2" });
    useTabStore.getState().openTableData({ connectionId: "c", database: "db_a", table: "users" });
    useTabStore.getState().setActiveTab(query);
    useTabStore.getState().closeTabsForDatabase("c", "db_a");
    const state = useTabStore.getState();
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]?.database).toBe("db_b");
    expect(state.activeTabId).toBe(state.tabs[0]?.id);
  });
});
