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

describe("DataGrid duplicate columns, NULL/empty semantics, and binary labels", () => {
  const duplicateColumns: QueryColumn[] = [
    { name: "id", columnType: "int", dataType: "int", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
    { name: "id", columnType: "int", dataType: "int", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false },
    { name: "bit_val", columnType: "bit(1)", dataType: "bit", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: true },
    { name: "vb", columnType: "varbinary(16)", dataType: "varbinary", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: true },
    { name: "geom", columnType: "geometry", dataType: "geometry", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: true },
    { name: "txt", columnType: "text", dataType: "text", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: false },
  ];

  it("renders both duplicate-named columns with unique header and cell identities", () => {
    render(
      <DataGrid
        columns={duplicateColumns}
        rows={[[
          { kind: "number", value: "1" },
          { kind: "number", value: "2" },
          { kind: "bytes", hex: "01", byteLen: 1, preview: "01" },
          { kind: "bytes", hex: "ABCD", byteLen: 2, preview: "AB CD" },
          { kind: "bytes", hex: "0001", byteLen: 2, preview: "00 01" },
          { kind: "text", value: "NULL" },
        ]]}
      />,
    );

    expect(screen.getByTestId("header-id-0")).toBeInTheDocument();
    expect(screen.getByTestId("header-id-1")).toBeInTheDocument();
    expect(screen.getByTestId("cell-0-id-0")).toHaveTextContent("1");
    expect(screen.getByTestId("cell-0-id-1")).toHaveTextContent("2");
    expect(screen.getByText("BIT (1 B)")).toBeInTheDocument();
    expect(screen.getByText("VARBINARY (2 B)")).toBeInTheDocument();
    expect(screen.getByText("GEOMETRY (2 B)")).toBeInTheDocument();
    // Text "NULL" must remain a literal string, not be styled as SQL NULL.
    expect(screen.getByText("NULL")).toHaveClass("block", "truncate");
    expect(screen.queryByText("无效 UTF-8")).not.toBeInTheDocument();
  });

  it("distinguishes SQL NULL, empty string, and literal NULL text", () => {
    const cols: QueryColumn[] = [
      { name: "v", columnType: "varchar(20)", dataType: "varchar", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: false },
    ];
    render(<DataGrid columns={cols} rows={[[{ kind: "null" }], [{ kind: "text", value: "" }], [{ kind: "text", value: "NULL" }]]} />);
    expect(screen.getAllByTestId("cell-0-v")).toHaveLength(1);
    expect(screen.getByTestId("cell-0-v").querySelector("span")).toHaveClass("italic");
    expect(screen.getByTestId("cell-1-v")).toHaveTextContent('""');
    expect(screen.getByTestId("cell-2-v")).toHaveTextContent("NULL");
    expect(screen.getByTestId("cell-2-v").querySelector("span")).toHaveClass("block");
  });

  it("validates numeric, JSON, and binary hex edits before calling onCellEdit", () => {
    const onCellEdit = vi.fn();
    const cols: QueryColumn[] = [
      { name: "amount", columnType: "decimal(12,2)", dataType: "decimal", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: false },
      { name: "payload", columnType: "json", dataType: "json", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: false },
      { name: "bin", columnType: "varbinary(8)", dataType: "varbinary", nullable: true, isPrimaryKey: false, isUnsigned: false, isBinary: true },
    ];
    const rows: CellValue[][] = [[{ kind: "number", value: "1.00" }, { kind: "json", value: "{}" }, { kind: "bytes", hex: "00", byteLen: 1, preview: "00" }]];
    render(<DataGrid columns={cols} rows={rows} editable onCellEdit={onCellEdit} />);

    fireEvent.doubleClick(screen.getByTestId("cell-0-amount"));
    const amountInput = screen.getByLabelText("编辑 amount");
    fireEvent.change(amountInput, { target: { value: "abc" } });
    fireEvent.keyDown(amountInput, { key: "Enter" });
    expect(screen.getByText("请输入有效的数字")).toBeInTheDocument();
    expect(onCellEdit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("取消编辑"));
    fireEvent.click(screen.getByLabelText("编辑单元格 1-payload"));
    const jsonInput = screen.getByLabelText("编辑 payload");
    fireEvent.change(jsonInput, { target: { value: "{bad}" } });
    fireEvent.keyDown(jsonInput, { key: "Enter" });
    expect(screen.getByText("JSON 语法无效")).toBeInTheDocument();
    expect(onCellEdit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("取消编辑"));

    fireEvent.click(screen.getByLabelText("编辑单元格 1-bin"));
    const binInput = screen.getByLabelText("编辑 bin");
    fireEvent.change(binInput, { target: { value: "abc" } });
    fireEvent.keyDown(binInput, { key: "Enter" });
    expect(screen.getByText("十六进制字节长度必须为偶数")).toBeInTheDocument();
    expect(onCellEdit).not.toHaveBeenCalled();
  });

  it("renders a 10,000 x 25 dataset with a bounded visible row set and stable column keys", () => {
    const cols: QueryColumn[] = Array.from({ length: 25 }, (_, index) => ({
      name: `c${index}`,
      columnType: "varchar(32)",
      dataType: "varchar",
      nullable: true,
      isPrimaryKey: false,
      isUnsigned: false,
      isBinary: false,
    }));
    const rows: CellValue[][] = Array.from({ length: 10_000 }, (_, rowIndex) =>
      Array.from({ length: 25 }, (_, colIndex) => ({ kind: "text", value: `${rowIndex}:${colIndex}` })),
    );
    const started = performance.now();
    render(<DataGrid columns={cols} rows={rows} />);
    const elapsed = performance.now() - started;
    const renderedRows = screen.getByTestId("data-grid").querySelectorAll("[data-testid^='grid-row-']");
    expect(renderedRows.length).toBeLessThan(80);
    expect(screen.getByTestId("header-c0")).toHaveAttribute("data-column-index", "0");
    expect(screen.getByTestId("header-c24")).toHaveAttribute("data-column-index", "24");
    expect(elapsed).toBeLessThan(4000);
  });
});

describe("DataGrid column comments", () => {
  it("renders optional MySQL comments as header hints and lets callers hide them", () => {
    const commented: QueryColumn[] = [
      { name: "id", columnType: "bigint unsigned", dataType: "bigint", nullable: false, isPrimaryKey: true, isUnsigned: true, isBinary: false, comment: "用户主键 ID" },
      { name: "name", columnType: "varchar(120)", dataType: "varchar", nullable: false, isPrimaryKey: false, isUnsigned: false, isBinary: false, comment: null },
    ];
    const { rerender } = render(<DataGrid columns={commented} rows={[[{ kind: "number", value: "1" }, { kind: "text", value: "陈知远" }]]} />);
    expect(screen.getByTestId("column-comment-id")).toHaveTextContent("用户主键 ID");
    expect(screen.queryByTestId("column-comment-name")).not.toBeInTheDocument();
    expect(screen.getByTestId("header-id")).toHaveAttribute("title", expect.stringContaining("用户主键 ID"));

    rerender(<DataGrid columns={commented} rows={[[{ kind: "number", value: "1" }, { kind: "text", value: "陈知远" }]]} showColumnComments={false} />);
    expect(screen.queryByTestId("column-comment-id")).not.toBeInTheDocument();
  });
});
