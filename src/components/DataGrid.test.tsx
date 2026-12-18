import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DataGrid } from "./DataGrid";
import type { CellValue, QueryColumn } from "../types/ipc";

const columns: QueryColumn[] = [
  { name: "id", columnType: "bigint unsigned", dataType: "bigint", nullable: false, isPrimaryKey: true, isUnsigned: true, isBinary: false },
  { name: "label", columnType: "varchar(120)", dataType: "varchar", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: false },
  { name: "flag", columnType: "tinyint(1)", dataType: "tinyint", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
  { name: "payload", columnType: "json", dataType: "json", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: false },
  { name: "blob_data", columnType: "blob", dataType: "blob", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: true },
];

const rows: CellValue[][] = [
  [
    { kind: "number", value: "9007199254740993" },
    { kind: "text", value: "中文测试🚀" },
    { kind: "bool", value: true },
    { kind: "json", value: '{"icon":"🐱","title":"OpenCat"}' },
    { kind: "bytes", hex: "FF00FE4142", byteLen: 5, preview: "FF 00 FE 41 42" },
  ],
  [
    { kind: "null" },
    { kind: "text", value: "" },
    { kind: "bool", value: false },
    { kind: "null" },
    { kind: "null" },
  ],
];

describe("DataGrid", () => {
  it("renders all CellValue kinds without losing 64-bit precision or garbling binary data", () => {
    render(<DataGrid columns={columns} rows={rows} />);

    expect(screen.getByText("9007199254740993")).toBeInTheDocument();
    expect(screen.getByText("中文测试🚀")).toBeInTheDocument();
    expect(screen.getByText("TRUE")).toBeInTheDocument();
    expect(screen.getByText("FALSE")).toBeInTheDocument();
    expect(screen.getAllByText("NULL").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("JSON").length).toBeGreaterThan(0);
    expect(screen.getByText('{"icon":"🐱","title":"OpenCat"}')).toBeInTheDocument();
    expect(screen.getByText("BLOB (5 B)")).toBeInTheDocument();
    expect(screen.getByText("FF 00 FE 41 42")).toBeInTheDocument();
    expect(screen.getByText('""')).toBeInTheDocument();
    expect(screen.queryByText(/\uFFFD/)).not.toBeInTheDocument();
  });

  it("keeps header and body cells on identical explicit pixel widths", () => {
    render(<DataGrid columns={columns} rows={rows} />);

    for (const column of columns) {
      const header = screen.getByTestId(`header-${column.name}`);
      const cell = screen.getByTestId(`cell-0-${column.name}`);
      expect(header.style.width).toBeTruthy();
      expect(header.style.width).toBe(cell.style.width);
      expect(header.style.minWidth).toBe(cell.style.minWidth);
      expect(header.style.maxWidth).toBe(cell.style.maxWidth);
      expect(cell.style.flex).toBe("0 0 auto");
      expect(cell.style.boxSizing).toBe("border-box");
      expect(header.parentElement?.style.width).toBe(cell.parentElement?.style.width);
    }
  });

  it("supports inline editing, dirty marking, and the cell inspector modal", () => {
    const onCellEdit = vi.fn();
    render(
      <DataGrid
        columns={columns}
        rows={rows}
        editable
        onCellEdit={onCellEdit}
        updatedCells={new Set(["0:1"])}
      />,
    );

    const editedCell = screen.getByTestId("cell-0-label");
    expect(editedCell.className).toContain("bg-amber-400/15");

    fireEvent.doubleClick(editedCell);
    const input = screen.getByLabelText("编辑 label");
    fireEvent.change(input, { target: { value: "修改后的中文 🎉" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onCellEdit).toHaveBeenCalledWith(0, 1, { kind: "text", value: "修改后的中文 🎉" });

    const inspectorButton = screen.getByLabelText("检查单元格 1-payload");
    fireEvent.click(inspectorButton);
    const modal = screen.getByTestId("cell-inspector");
    expect(within(modal).getByText("JSON 格式有效")).toBeInTheDocument();
    expect(within(modal).getByLabelText("JSON 内容")).toHaveValue('{"icon":"🐱","title":"OpenCat"}');

    fireEvent.click(within(modal).getByRole("button", { name: "设为 NULL" }));
    expect(onCellEdit).toHaveBeenCalledWith(0, 3, { kind: "null" });
  });

  it("shows a hex dump for BLOB values in the inspector", () => {
    render(<DataGrid columns={columns} rows={rows} />);
    fireEvent.click(screen.getByLabelText("检查单元格 1-blob_data"));
    const modal = screen.getByTestId("cell-inspector");
    expect(within(modal).getByText(/BLOB · 5 bytes/)).toBeInTheDocument();
    expect(within(modal).getByTestId("hex-dump").textContent).toContain("FF 00 FE 41 42");
  });
});
