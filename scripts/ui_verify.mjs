#!/usr/bin/env node
// Real-browser UI verification for OpenCat's 10,000 x 25 table/grid:
// frame pacing, sticky header alignment, unicode rendering, and screenshots.
// Runs the Vite production preview (browser mock transport) in headless Chrome.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const ROOT = process.cwd();
const OUT = join(ROOT, "artifacts", "t7");
mkdirSync(OUT, { recursive: true });

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 4173;
const BASE = `http://127.0.0.1:${PORT}/`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServer(url, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // keep polling
    }
    await sleep(150);
  }
  throw new Error(`Vite preview did not start at ${url}`);
}

const preview = spawn("pnpm", ["exec", "vite", "preview", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], {
  cwd: ROOT,
  stdio: ["ignore", "pipe", "pipe"],
});
let previewLog = "";
preview.stdout.on("data", (chunk) => (previewLog += chunk.toString()));
preview.stderr.on("data", (chunk) => (previewLog += chunk.toString()));

const report = {
  generatedAt: new Date().toISOString(),
  baseUrl: BASE,
  browser: { executable: CHROME, headless: true },
  consoleErrors: [],
  pageErrors: [],
  scenarios: {},
};

let browser;
try {
  await waitForServer(BASE);
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ["--enable-gpu", "--use-angle=metal", "--ignore-gpu-blocklist"],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on("console", (msg) => {
    if (msg.type() === "error") report.consoleErrors.push(msg.text());
  });
  page.on("pageerror", (error) => report.pageErrors.push(String(error)));

  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="connection-row-conn-local"]', { timeout: 15000 });

  // Open 10,000 x 25 benchmark table from the live explorer.
  await page.dblclick('[data-testid="connection-row-conn-local"]');
  await page.waitForSelector('[data-testid="database-row-opencat_demo"]', { timeout: 15000 });
  await page.click('[data-testid="database-row-opencat_demo"]');
  await page.waitForSelector('[data-testid="table-row-benchmark_10000"]', { timeout: 15000 });
  await page.click('[data-testid="table-row-benchmark_10000"]');
  await page.waitForSelector('[data-testid="table-data-grid"]', { timeout: 20000 });
  await page.waitForSelector('[data-testid="header-id"]', { timeout: 20000 });
  await sleep(400);

  // The table browser now defaults to 1,000 rows per page.
  await page.waitForFunction(
    () => document.querySelector('[data-testid="table-data-grid"]')?.getAttribute("aria-rowcount") === "1001",
    null,
    { timeout: 20000 },
  );
  await sleep(500);

  const rowCount = await page.getAttribute('[data-testid="table-data-grid"]', "aria-rowcount");
  const colCount = await page.getAttribute('[data-testid="table-data-grid"]', "aria-colcount");
  // Scroll to the very bottom of the 1000-row page and verify the final row renders.
  await page.evaluate(() => {
    const grid = document.querySelector('[data-testid="table-data-grid"]');
    if (grid) grid.scrollTop = grid.scrollHeight;
  });
  await sleep(400);
  const text1000 = await page.textContent('[data-testid="cell-999-name"]').catch(() => null);
  await page.evaluate(() => {
    const grid = document.querySelector('[data-testid="table-data-grid"]');
    if (grid) grid.scrollTop = 0;
  });
  await sleep(200);

  // Verify the pagination controls and optional Chinese column comments.
  const pagination = await page.evaluate(() => ({
    pageSize: document.querySelector('select[aria-label="每页行数"]')?.value ?? null,
    pageInput: document.querySelector('input[aria-label="当前页码"]')?.value ?? null,
    nameComment: document.querySelector('[data-testid="column-comment-name"]')?.textContent?.trim() ?? null,
  }));
  report.scenarios.pagination = pagination;

  // Measure sticky header vs first visible body cell alignment across scroll positions.
  const alignmentSamples = await page.evaluate(async () => {
    const grid = document.querySelector('[data-testid="table-data-grid"]');
    if (!grid) throw new Error("grid missing");
    const header = grid.querySelector('[role="row"]');
    const samples = [];
    const steps = [0, 137, 733, 2111, 5007];
    for (const x of steps) {
      grid.scrollLeft = Math.min(x, grid.scrollWidth - grid.clientWidth);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const headers = Array.from(header.querySelectorAll('[role="columnheader"]'));
      const bodyRow = grid.querySelector('[data-testid^="grid-row-"]');
      if (!bodyRow || headers.length === 0) continue;
      const cells = Array.from(bodyRow.querySelectorAll('[data-testid^="cell-"]'));
      const maxDelta = Math.max(
        ...headers.slice(0, cells.length).map((h, i) => {
          const hr = h.getBoundingClientRect();
          const cr = cells[i].getBoundingClientRect();
          return Math.max(Math.abs(hr.left - cr.left), Math.abs(hr.width - cr.width), Math.abs(hr.right - cr.right));
        }),
      );
      const gutterHeader = header.querySelector("div");
      const gutterCell = bodyRow.querySelector("div");
      const gutterDelta = gutterHeader && gutterCell
        ? Math.max(
            Math.abs(gutterHeader.getBoundingClientRect().left - gutterCell.getBoundingClientRect().left),
            Math.abs(gutterHeader.getBoundingClientRect().width - gutterCell.getBoundingClientRect().width),
          )
        : null;
      const topDelta = Math.abs(header.getBoundingClientRect().top - grid.getBoundingClientRect().top);
      samples.push({
        scrollLeft: grid.scrollLeft,
        maxHeaderBodyDeltaPx: Number(maxDelta.toFixed(3)),
        gutterDeltaPx: gutterDelta === null ? null : Number(gutterDelta.toFixed(3)),
        headerStickyTopDeltaPx: Number(topDelta.toFixed(3)),
        renderedRows: bodyRow.parentElement.children.length,
      });
    }
    grid.scrollLeft = 0;
    grid.scrollTop = 0;
    return samples;
  });

  // Column resize interaction: drag separator on "code" column.
  const resizeResult = await page.evaluate(() => {
    const header = document.querySelector('[data-testid="header-code"]');
    if (!header) return null;
    const before = header.getBoundingClientRect().width;
    const sep = header.querySelector('[role="separator"]');
    const rect = sep.getBoundingClientRect();
    return { before, startX: rect.left + rect.width / 2, startY: rect.top + rect.height / 2 };
  });
  if (resizeResult) {
    await page.mouse.move(resizeResult.startX, resizeResult.startY);
    await page.mouse.down();
    await page.mouse.move(resizeResult.startX + 80, resizeResult.startY, { steps: 8 });
    await page.mouse.up();
    await sleep(150);
    const after = await page.evaluate(() => document.querySelector('[data-testid="header-code"]').getBoundingClientRect().width);
    report.scenarios.columnResize = { before: resizeResult.before, after, delta: after - resizeResult.before };
    // reset to a sane width so screenshots are clean
    await page.mouse.move(resizeResult.startX + 80, resizeResult.startY);
    await page.mouse.down();
    await page.mouse.move(resizeResult.startX - 20, resizeResult.startY, { steps: 8 });
    await page.mouse.up();
  }

  // Frame-pacing measurement while continuously scrolling vertically + horizontally.
  const frameStats = await page.evaluate(async () => {
    const grid = document.querySelector('[data-testid="table-data-grid"]');
    if (!grid) throw new Error("grid missing");
    const intervals = [];
    let last = performance.now();
    let running = true;
    function tick(now) {
      intervals.push(now - last);
      last = now;
      if (running) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
    const longTasks = [];
    let observer = null;
    if ("PerformanceObserver" in window) {
      try {
        observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) longTasks.push(entry.duration);
        });
        observer.observe({ entryTypes: ["longtask"] });
      } catch {
        observer = null;
      }
    }
    const start = performance.now();
    let frame = 0;
    const durationMs = 3000;
    await new Promise((resolve) => {
      function scrollStep(now) {
        const elapsed = now - start;
        if (elapsed > durationMs) {
          running = false;
          resolve();
          return;
        }
        const progress = elapsed / durationMs;
        const vertical = (grid.scrollHeight - grid.clientHeight) * ((progress * 2) % 1);
        const horizontal = (grid.scrollWidth - grid.clientWidth) * Math.abs(Math.sin(progress * Math.PI * 3));
        grid.scrollTop = vertical;
        grid.scrollLeft = horizontal;
        frame += 1;
        requestAnimationFrame(scrollStep);
      }
      requestAnimationFrame(scrollStep);
    });
    if (observer) observer.disconnect();
    intervals.shift();
    const sorted = [...intervals].sort((a, b) => a - b);
    const percentile = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
    const mean = intervals.reduce((sum, value) => sum + value, 0) / Math.max(1, intervals.length);
    return {
      frames: intervals.length,
      durationMs,
      meanFrameMs: Number(mean.toFixed(2)),
      medianFrameMs: Number(percentile(0.5).toFixed(2)),
      p95FrameMs: Number(percentile(0.95).toFixed(2)),
      p99FrameMs: Number(percentile(0.99).toFixed(2)),
      maxFrameMs: Number(Math.max(...intervals).toFixed(2)),
      averageFps: Number((1000 / mean).toFixed(1)),
      droppedFramesOver20ms: intervals.filter((value) => value > 20).length,
      droppedFramesOver33ms: intervals.filter((value) => value > 33.4).length,
      longTasks: longTasks.length,
      longTaskTotalMs: Number(longTasks.reduce((sum, value) => sum + value, 0).toFixed(1)),
      renderedRows: grid.querySelectorAll('[data-testid^="grid-row-"]').length,
    };
  });

  // Capture screenshots at 1440x900.
  await page.evaluate(() => {
    const grid = document.querySelector('[data-testid="table-data-grid"]');
    if (grid) {
      grid.scrollTop = 0;
      grid.scrollLeft = 0;
    }
  });
  await sleep(250);
  await page.screenshot({ path: join(OUT, "ui-1440x900-table-10k.png") });

  // Dark theme + unicode query result (duplicate columns, CJK, emoji, NULL).
  await page.click('button[aria-label="切换到深色主题"]');
  await sleep(200);
  await page.click('button:has-text("新建查询")');
  await page.waitForSelector('[data-testid="query-view"]');
  await sleep(300);

  // Type into CodeMirror editor.
  const editor = page.locator(".cm-content").first();
  await editor.click();
  await page.keyboard.press("Meta+A");
  await page.keyboard.insertText("SELECT id, title_zh, title_ja, title_ko, note, status FROM benchmark_10000 LIMIT 50; SELECT 1 AS id, 2 AS id, '𠀀𠮷🚀' AS rare, NULL AS n, '' AS empty_str;");
  await page.click('button:has-text("运行全部")');
  await page.waitForSelector('[data-testid="query-result-grid"]', { timeout: 15000 });
  await page.waitForSelector('[aria-label="结果 2"]', { timeout: 15000 });
  await page.click('[aria-label="结果 2"]');
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(OUT, "ui-1440x900-dark-duplicate-unicode.png") });
  const unicodeCells = await page.evaluate(() => {
    const grid = document.querySelector('[data-testid="query-result-grid"]');
    const texts = Array.from(grid.querySelectorAll('[data-testid^="header-"]')).map((el) => el.getAttribute("data-testid"));
    const cellTexts = Array.from(grid.querySelectorAll('[data-testid^="cell-0-"]')).map((el) => el.textContent ?? "");
    return { headers: texts, cellTexts, hasReplacementChar: document.body.innerText.includes("\uFFFD") };
  });
  report.scenarios.unicodeQuery = unicodeCells;

  // Rapid interactions: slow-then-fast query must not let the stale slow result win.
  await page.click('button:has-text("新建查询")');
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="query-view"]').length >= 2,
    null,
    { timeout: 10000 },
  );
  const activeQuery = page.locator('[data-testid="query-view"]:visible').last();
  await activeQuery.waitFor({ state: "visible", timeout: 5000 });
  await sleep(250);
  const raceEditor = activeQuery.locator(".cm-content").first();
  await raceEditor.click();
  await page.keyboard.press("Meta+A");
  await page.keyboard.insertText("SELECT SLEEP(2) AS slow;");
  await activeQuery.locator('button:has-text("运行全部")').first().click();
  await sleep(250);
  await raceEditor.click();
  await page.keyboard.press("Meta+A");
  await page.keyboard.insertText("SELECT 'fast-wins' AS winner;");
  await activeQuery.locator('button:has-text("运行全部")').first().click();
  const raceGrid = activeQuery.locator('[data-testid="query-result-grid"]').first();
  await raceGrid.waitFor({ state: "visible", timeout: 15000 });
  await page.waitForFunction(() => {
    const grids = Array.from(document.querySelectorAll('[data-testid="query-result-grid"]'));
    return grids.some((grid) => {
      const rect = grid.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && grid.textContent?.includes("fast-wins");
    });
  }, null, { timeout: 5000 });
  await sleep(2300);
  const raceText = await raceGrid.textContent();
  report.scenarios.queryRace = {
    resultGridTextContainsFastWins: Boolean(raceText && raceText.includes("fast-wins")),
    resultGridTextContainsSlow: Boolean(raceText && raceText.includes("slow")),
  };

  // 900x700 layout screenshot.
  await page.setViewportSize({ width: 900, height: 700 });
  await sleep(350);
  await page.screenshot({ path: join(OUT, "ui-900x700-dark-query.png") });

  // Light theme at 900x700 as well.
  await page.click('button[aria-label="切换到浅色主题"]');
  await page.click('button:has-text("benchmark_10000")').catch(() => {});
  await page.waitForSelector('[data-testid="table-data-grid"]', { timeout: 10000 }).catch(() => {});
  await sleep(300);
  await page.screenshot({ path: join(OUT, "ui-900x700-light-table.png") });

  // Modal keyboard/focus trap + Escape restore check.
  await page.click('button:has-text("新建连接")');
  await page.waitForSelector('[role="dialog"]', { timeout: 5000 });
  await page.waitForFunction(() => {
    const dialog = document.querySelector('[role="dialog"]');
    return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement));
  }, null, { timeout: 2000 });
  const modalFocus = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const active = document.activeElement;
    return {
      role: dialog?.getAttribute("role"),
      ariaModal: dialog?.getAttribute("aria-modal"),
      labelledBy: dialog?.getAttribute("aria-labelledby"),
      focusInsideDialog: Boolean(dialog && active && dialog.contains(active)),
      activeTestId: active?.getAttribute("data-testid") ?? null,
      activeTag: active?.tagName ?? null,
    };
  });
  await page.keyboard.press("Escape");
  await page.waitForSelector('[role="dialog"]', { state: "detached", timeout: 5000 });
  await sleep(50);
  const focusAfterClose = await page.evaluate(() => ({
    tag: document.activeElement?.tagName,
    text: document.activeElement?.textContent?.trim().slice(0, 40) ?? null,
    insideDialog: Boolean(document.querySelector('[role="dialog"]')),
  }));

  report.scenarios.tableGrid = {
    rows: rowCount,
    columns: colCount,
    textAtRow1000: text1000,
    alignmentSamples,
    frameStats,
  };
  report.scenarios.modal = { modalFocus, focusAfterClose };
  report.scenarios.consoleErrors = report.consoleErrors;
  report.scenarios.pageErrors = report.pageErrors;
} finally {
  if (browser) await browser.close();
  preview.kill("SIGTERM");
}

report.consoleErrorsCount = report.consoleErrors.length;
report.pageErrorsCount = report.pageErrors.length;
writeFileSync(join(OUT, "ui-metrics.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
