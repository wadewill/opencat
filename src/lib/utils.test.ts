import { describe, expect, it } from "vitest";

import {
  binaryTypeLabel,
  defaultCollationForCharset,
  defaultColumnWidths,
  estimateColumnWidth,
  formatDateTime,
  parseJsonCell,
  unicodeDisplayWidth,
  validateHexInput,
} from "./utils";
import type { QueryColumn } from "../types/ipc";

function column(overrides: Partial<QueryColumn>): QueryColumn {
  return {
    name: "col",
    columnType: "varchar(64)",
    dataType: "varchar",
    nullable: true,
    isPrimaryKey: false,
    isUnsigned: false,
    isBinary: false,
    ...overrides,
  };
}

describe("unicode display width and column estimates", () => {
  it("counts CJK and emoji as double width instead of UTF-16 length", () => {
    expect(unicodeDisplayWidth("abc")).toBe(3);
    expect(unicodeDisplayWidth("中文")).toBe(4);
    expect(unicodeDisplayWidth("🚀")).toBe(2);
    expect(unicodeDisplayWidth("中文🚀")).toBe(6);
    expect(unicodeDisplayWidth("𠀀𠮷")).toBe(4);
    expect(estimateColumnWidth("中文列")).toBeGreaterThan(estimateColumnWidth("a"));
    expect(defaultColumnWidths([column({ name: "id", columnType: "bigint" }), column({ name: "id", columnType: "bigint" })])).toEqual({
      "0:id": expect.any(Number),
      "1:id": expect.any(Number),
    });
  });
});

describe("deterministic date and JSON utilities", () => {
  it("keeps MySQL timezone-less datetimes verbatim and renders UTC explicitly", () => {
    expect(formatDateTime("2026-01-02 03:04:05")).toBe("2026-01-02 03:04:05");
    expect(formatDateTime("2026-01-02T03:04:05")).toBe("2026-01-02 03:04:05");
    expect(formatDateTime("2026-01-02T03:04:05Z")).toBe("2026-01-02 03:04:05 UTC");
    expect(formatDateTime("2026-01-02T03:04:05+08:00")).toBe("2026-01-01 19:04:05 UTC");
    expect(formatDateTime("not-a-date")).toBe("not-a-date");
    expect(formatDateTime(null)).toBe("—");
  });

  it("parses valid JSON once and reports invalid JSON without throwing", () => {
    const valid = parseJsonCell('{"a":1,"b":[2]}');
    expect(valid.valid).toBe(true);
    expect(valid.compact).toBe('{"a":1,"b":[2]}');
    expect(valid.formatted).toContain("\n");
    const invalid = parseJsonCell("{bad}");
    expect(invalid.valid).toBe(false);
    expect(invalid.formatted).toBe("{bad}");
  });

  it("validates even-length hex input and rejects invalid characters", () => {
    expect(validateHexInput("FF00FE")).toEqual({ valid: true });
    expect(validateHexInput("0xab cd")).toEqual({ valid: true });
    expect(validateHexInput("abc").valid).toBe(false);
    expect(validateHexInput("zz").valid).toBe(false);
  });
});

describe("binary labels and charset collations", () => {
  it("maps binary columns to accurate labels", () => {
    expect(binaryTypeLabel("bit(1)", true)).toBe("BIT");
    expect(binaryTypeLabel("varbinary(64)", true)).toBe("VARBINARY");
    expect(binaryTypeLabel("binary(16)", true)).toBe("BINARY");
    expect(binaryTypeLabel("blob", true)).toBe("BLOB");
    expect(binaryTypeLabel("longblob", true)).toBe("LONGBLOB");
    expect(binaryTypeLabel("geometry", true)).toBe("GEOMETRY");
    expect(binaryTypeLabel("point", true)).toBe("GEOMETRY");
  });

  it("uses valid charset-specific default collations", () => {
    expect(defaultCollationForCharset("utf8mb4")).toBe("utf8mb4_0900_ai_ci");
    expect(defaultCollationForCharset("utf8mb3")).toBe("utf8mb3_general_ci");
    expect(defaultCollationForCharset("utf8")).toBe("utf8mb3_general_ci");
    expect(defaultCollationForCharset("latin1")).toBe("latin1_swedish_ci");
    expect(defaultCollationForCharset("ascii")).toBe("ascii_general_ci");
  });
});

describe("validateMysqlColumnType", () => {
  it("accepts legitimate MySQL 8 types", async () => {
    const { validateMysqlColumnType } = await import("./utils");
    for (const type of [
      "INT",
      "BIGINT UNSIGNED",
      "VARCHAR(255)",
      "DECIMAL(12,2) UNSIGNED",
      "DOUBLE PRECISION",
      "DATETIME(6)",
      "TIMESTAMP(3)",
      "ENUM('a','b')",
      "SET('x','y')",
      "JSON",
      "BLOB",
      "VARBINARY(16)",
      "BIT(1)",
      "GEOMETRY",
      "NATIONAL VARCHAR(20)",
      "CHARACTER VARYING(32)",
    ]) {
      expect(validateMysqlColumnType(type), type).toMatchObject({ valid: true });
    }
  });

  it("rejects unsafe or unsupported types", async () => {
    const { validateMysqlColumnType } = await import("./utils");
    for (const type of ["TEXT; DROP TABLE users", "VARCHAR(10) UNSIGNED UNSIGNED", "NOT_A_TYPE", "ENUM()", "DECIMAL(12,2", "VARCHAR(abc)", "INT UNSIGNED SIGNED"]) {
      expect(validateMysqlColumnType(type).valid, type).toBe(false);
    }
  });
});
