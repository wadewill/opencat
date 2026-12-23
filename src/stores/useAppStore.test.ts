import { beforeEach, describe, expect, it } from "vitest";

import { ACTIVITY_SQL_MAX_LENGTH, useAppStore } from "./useAppStore";

beforeEach(() => {
  useAppStore.setState({ activityLogs: [], toasts: [] });
});

describe("useAppStore activity SQL cap", () => {
  it("truncates oversized SQL summaries at a hard character limit", () => {
    useAppStore.getState().addActivity({
      kind: "query",
      title: "long query",
      success: true,
      sql: "SELECT ".repeat(ACTIVITY_SQL_MAX_LENGTH),
    });
    const sql = useAppStore.getState().activityLogs[0]?.sql ?? "";
    expect(sql).toHaveLength(ACTIVITY_SQL_MAX_LENGTH);
    expect(sql.endsWith("…")).toBe(true);
  });

  it("keeps short SQL unchanged", () => {
    useAppStore.getState().addActivity({
      kind: "query",
      title: "short query",
      success: true,
      sql: "SELECT 1",
    });
    expect(useAppStore.getState().activityLogs[0]?.sql).toBe("SELECT 1");
  });
});
