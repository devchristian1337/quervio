// One Result Set in a Glide Data Grid. Rows live in Rust (ADR 0001): the grid
// fetches 200-row blocks as they scroll into view. A new Execution reuses the
// grid and resets it before drawing, so nothing cached outlives its rows.
//
// The look follows the app theme: quiet headers with a sort arrow, the sorted
// column tinted, numbers right-aligned, horizontal rules only, and a footer
// with the row count. Sorting happens in Rust over every row.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  CompactSelection,
  DataEditor,
  GridCellKind,
  type DataEditorRef,
  type DrawCellCallback,
  type DrawHeaderCallback,
  type GridCell,
  type GridColumn,
  type GridSelection,
  type Item,
  type Theme as GridTheme,
} from "@glideapps/glide-data-grid";
import "@glideapps/glide-data-grid/dist/index.css";
import { X } from "lucide-react";
import { Checkbox } from "@/components/ui/radix-checkbox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { save } from "@tauri-apps/plugin-dialog";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { toast } from "@/components/ui/basic-toast";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { ValueViewer } from "@/components/ValueViewer";
import { api, errorMessage, type CopyFormat } from "@/lib/api";
import { mix, withAlpha } from "@/lib/color";
import { appliedSort, CellKind, chosenSort, decodeWindow, firstBlock, onSortApplied, requestSort, ROW_BLOCK as BLOCK, type Cell, type ResultSort } from "@/lib/results";
import {
  displayCellText,
  fitText,
  GRID_SIZES,
  mergeColumnWidths,
  MIN_COLUMN_WIDTH,
  minimumColumnWidths,
  SORT_ZONE,
  type MeasureGridText,
} from "@/lib/result-column-widths";
import type { Palette } from "@/lib/themes";
import { useTheme } from "@/lib/use-theme";
import { useQueries, type ResultSetSummary } from "@/stores/queries";
import { useSettings, type Density } from "@/stores/settings";

// The app's bundled faces (src/index.css): Inter, or JetBrains Mono on request.
const MONO = "'JetBrains Mono', 'Cascadia Code', Consolas, monospace";
const SANS = "Inter, 'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif";

/** Whether the bundled fonts are in, so the canvas draws with them and not a fallback. */
function useFontsReady() {
  const [ready, setReady] = useState(() => document.fonts.check('13px "Inter"') && document.fonts.check('13px "JetBrains Mono"'));
  useEffect(() => {
    if (ready) return;
    let live = true;
    void Promise.all([
      document.fonts.load('400 13px "Inter"'),
      document.fonts.load('500 12px "Inter"'),
      document.fonts.load('400 13px "JetBrains Mono"'),
    ]).then(
      () => live && setReady(true),
    );
    return () => {
      live = false;
    };
  }, [ready]);
  return ready;
}

/**
 * Draws a number right-aligned with tabular figures: every digit takes the
 * width of the widest one, so digits line up down the column. The canvas has
 * no font-variant-numeric, and Inter's default digits are proportional.
 */
interface Glyphs {
  /** The widest digit's advance. */
  digit: number;
  /** Each character's own advance. */
  widths: Map<string, number>;
}

/** Character widths per canvas font: measureText per glyph on every draw adds up over thousands of cells. */
const glyphCache = new Map<string, Glyphs>();

function glyphsFor(ctx: CanvasRenderingContext2D): Glyphs {
  let glyphs = glyphCache.get(ctx.font);
  if (!glyphs) {
    const widths = new Map<string, number>();
    for (const d of "0123456789") widths.set(d, ctx.measureText(d).width);
    glyphs = { digit: Math.max(...widths.values()), widths };
    glyphCache.set(ctx.font, glyphs);
  }
  return glyphs;
}

function glyphWidth(ctx: CanvasRenderingContext2D, glyphs: Glyphs, c: string) {
  let width = glyphs.widths.get(c);
  if (width === undefined) {
    width = ctx.measureText(c).width;
    glyphs.widths.set(c, width);
  }
  return width;
}

/** The width of `text` with every digit as wide as the widest one. */
function tabularWidth(ctx: CanvasRenderingContext2D, text: string) {
  const glyphs = glyphsFor(ctx);
  let sum = 0;
  for (const c of text) sum += c >= "0" && c <= "9" ? glyphs.digit : glyphWidth(ctx, glyphs, c);
  return sum;
}

function drawTabular(ctx: CanvasRenderingContext2D, text: string, right: number, middle: number) {
  const glyphs = glyphsFor(ctx);
  let x = right - tabularWidth(ctx, text);
  for (const c of text) {
    const own = glyphWidth(ctx, glyphs, c);
    const w = c >= "0" && c <= "9" ? glyphs.digit : own;
    ctx.fillText(c, x + (w - own) / 2, middle);
    x += w;
  }
}

/** Fitted text per font, room and value: scrolling draws the same cells frame after frame. */
const fittedCache = new Map<string, string>();
const FITTED_CACHE_MAX = 20_000;

function fitCached(key: string, fit: () => string) {
  let text = fittedCache.get(key);
  if (text === undefined) {
    if (fittedCache.size >= FITTED_CACHE_MAX) fittedCache.clear();
    text = fit();
    fittedCache.set(key, text);
  }
  return text;
}
// Shared with the results panel, which sizes each grid's box to its rows.
const SIZES = GRID_SIZES;

function gridTheme(p: Palette, kind: "light" | "dark", density: Density, monospace: boolean): Partial<GridTheme> {
  const size = SIZES[density];
  return {
    accentColor: p.accent,
    accentFg: p.accentFg,
    accentLight: withAlpha(p.accent, kind === "dark" ? 0.22 : 0.14),
    textDark: p.fg,
    textMedium: p.muted,
    textLight: withAlpha(p.muted, 0.8),
    textBubble: p.fg,
    textHeader: p.muted,
    textHeaderSelected: p.accentFg,
    textGroupHeader: p.muted,
    bgCell: p.bg,
    bgCellMedium: mix(p.fg, p.bg, 0.03),
    bgHeader: p.bg,
    bgHeaderHasFocus: mix(p.fg, p.bg, 0.06),
    bgHeaderHovered: mix(p.fg, p.bg, 0.05),
    bgBubble: mix(p.fg, p.bg, 0.08),
    bgBubbleSelected: p.bg,
    bgSearchResult: withAlpha(p.accent, 0.25),
    borderColor: withAlpha(p.fg, 0.07),
    horizontalBorderColor: withAlpha(p.fg, 0.06),
    headerBottomBorderColor: withAlpha(p.fg, 0.14),
    drilldownBorder: withAlpha(p.fg, 0.1),
    linkColor: p.accent,
    cellHorizontalPadding: size.padding,
    cellVerticalPadding: 3,
    headerIconSize: 16,
    fontFamily: monospace ? MONO : SANS,
    baseFontStyle: `${monospace ? size.font - 1 : size.font}px`,
    headerFontStyle: `500 ${size.font - 1}px`,
    // Row numbers sit a step under the values, never under 11 px (10 px in Compact).
    markerFontStyle: `${Math.max(11, size.font - 2)}px`,
    editorFontSize: `${size.font}px`,
  };
}

function plural(count: number, noun: string) {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

const emptySelection: GridSelection = {
  columns: CompactSelection.empty(),
  rows: CompactSelection.empty(),
};

/** Selected [start, end) ranges: keep Ctrl-click gaps without enumerating rows. */
function selectedBlock(selection: GridSelection, rows: number, columns: number) {
  const range = selection.current?.range;
  if (range) {
    return { rows: [[range.y, range.y + range.height]], columns: [[range.x, range.x + range.width]] } as const;
  }
  if (selection.columns.length > 0) {
    return { rows: [[0, rows]], columns: selection.columns.items } as const;
  }
  if (selection.rows.length > 0) {
    return { rows: selection.rows.items, columns: [[0, columns]] } as const;
  }
  return null;
}

// lucide's ArrowUp, drawn on the canvas.
const ARROW = [new Path2D("m5 12 7-7 7 7"), new Path2D("M12 19V5")];

function drawArrow(ctx: CanvasRenderingContext2D, x: number, y: number, color: string, down: boolean) {
  const size = 14;
  ctx.save();
  ctx.translate(x + size / 2, y + size / 2);
  if (down) ctx.rotate(Math.PI);
  ctx.scale(size / 24, size / 24);
  ctx.translate(-12, -12);
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const path of ARROW) ctx.stroke(path);
  ctx.restore();
}

const EMPTY_ROW_THEME: Partial<GridTheme> = { horizontalBorderColor: "transparent" };
const KEYBINDINGS = { copy: false, paste: false, search: false } as const;

interface Props {
  tabId: string;
  /** The Execution the Result Set belongs to (QueryTab.runId). */
  runId: number;
  set: ResultSetSummary;
}

/** Blocks kept per grid (64 × 200 rows): scrolling through a million rows must not copy them all into the page. */
const MAX_BLOCKS = 64;

/** Keeps `blocks` at MAX_BLOCKS by dropping the ones farthest from `near`, the block just read: those are off screen. */
function evictFarBlocks(blocks: Map<number, Cell[][]>, near: number) {
  if (blocks.size <= MAX_BLOCKS) return;
  const far = [...blocks.keys()].sort((a, b) => Math.abs(b - near) - Math.abs(a - near));
  for (const block of far.slice(0, blocks.size - MAX_BLOCKS)) blocks.delete(block);
}

/** The blocks a grid starts a run with: the first one if it was read before the output was shown. */
function startingBlocks(tabId: string, runId: number, index: number) {
  const rows = firstBlock(tabId, runId, index);
  return new Map<number, Cell[][]>(rows ? [[0, rows]] : []);
}

// Memoized: its props change only when its own Result Set does.
export default memo(function ResultGrid({ tabId, runId, set }: Props) {
  const theme = useTheme();
  const { density, monospace } = useSettings((s) => s.settings.results);
  const p = theme.palette;
  const fontsReady = useFontsReady();
  const gridRef = useRef<DataEditorRef>(null);
  const gridViewport = useRef<HTMLDivElement>(null);
  const [gridWidth, setGridWidth] = useState(0);
  const [freezeThrough, setFreezeThrough] = useState(0);
  const [menuColumn, setMenuColumn] = useState<number | null>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const findRevision = useRef(0);
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const [match, setMatch] = useState<Item | null>(null);
  const [findMessage, setFindMessage] = useState("");
  const [finding, setFinding] = useState(false);
  const [initialBlocks] = useState(() => startingBlocks(tabId, runId, set.index));
  const blocks = useRef(initialBlocks);
  const pending = useRef(new Set<number>());
  const [selection, setSelection] = useState<GridSelection>(emptySelection);
  // Arrow gestures must bypass Glide's header selection, including its Shift
  // anchor, which is updated on pointer-down before onHeaderClicked runs.
  const sortGesture = useRef<{ column: number; pointerId: number } | null>(null);
  const [widths, setWidths] = useState<Record<number, number>>({});
  const [measuredWidths, setMeasuredWidths] = useState<number[]>([]);
  const [viewer, setViewer] = useState<{ row: number; column: number } | null>(null);
  // The sort the rows have in Rust, whichever grid asked for it.
  const sorted = useSyncExternalStore(onSortApplied, () => appliedSort(tabId, runId, set.index));
  const sort = sorted?.sort ?? null;
  // Bumped after a sort so every cell is read again in the new order.
  const [order, setOrder] = useState(0);
  const matchHighlight = useMemo(() => match ? [{
    range: { x: match[0], y: match[1], width: 1, height: 1 },
    color: p.accent,
    style: "solid-outline" as const,
  }] : undefined, [match, p.accent]);

  useLayoutEffect(() => {
    const viewport = gridViewport.current;
    if (!viewport) return;
    const observer = new ResizeObserver(([entry]) => setGridWidth(entry.contentRect.width));
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  // fontsReady is a dependency on purpose: a new theme object redraws the canvas in the loaded font.
  const base = useMemo(
    () => gridTheme(p, theme.kind, density, monospace),
    [p, theme.kind, density, monospace, fontsReady],
  );
  const sortedTint = useMemo(() => mix(p.accent, p.bg, theme.kind === "dark" ? 0.09 : 0.06), [p, theme.kind]);
  const nullTheme = useMemo<Partial<GridTheme>>(
    () => ({ textDark: withAlpha(p.muted, 0.75), baseFontStyle: `italic ${base.baseFontStyle}` }),
    [p.muted, base.baseFontStyle],
  );

  const measure = useMemo<MeasureGridText>(() => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    const bodyFont = `${base.baseFontStyle} ${base.fontFamily}`;
    ctx.font = bodyFont;
    const digit = Math.max(...[..."0123456789"].map((character) => ctx.measureText(character).width));
    return (text, role) => {
      ctx.font = role === "header" ? `${base.headerFontStyle} ${base.fontFamily}`
        : role === "null" ? `italic ${bodyFont}` : bodyFont;
      // Match drawTabular: Inter numbers use the widest digit's advance.
      if (role === "number" && !monospace) {
        return [...text].reduce((sum, character) => sum + (character >= "0" && character <= "9" ? digit : ctx.measureText(character).width), 0);
      }
      return ctx.measureText(text).width;
    };
  }, [base.baseFontStyle, base.headerFontStyle, base.fontFamily, monospace, fontsReady]);

  const headerWidths = useMemo(
    () => minimumColumnWidths(set.columns, set.kinds, [], base.cellHorizontalPadding!, measure),
    [set.columns, set.kinds, base.cellHorizontalPadding, measure],
  );
  const minimumWidths = useMemo(
    () => mergeColumnWidths(measuredWidths, headerWidths),
    [measuredWidths, headerWidths],
  );

  // Rows read before a sort are in another order: read them all again.
  const shownSort = useRef(sorted);
  useLayoutEffect(() => {
    if (shownSort.current === sorted) return;
    shownSort.current = sorted;
    blocks.current = new Map();
    pending.current = new Set();
    ++findRevision.current;
    setMatch(null);
    setFindMessage("");
    setOrder((value) => value + 1);
  }, [sorted]);

  // A new Execution's rows, widths and sort replace the last run's before the
  // frame is drawn: the grid stays, so nothing blinks out in between. The
  // run counts per tab, so the tab is part of what is shown, too.
  const shownRun = useRef(`${tabId}\u0000${runId}`);
  useLayoutEffect(() => {
    if (shownRun.current === `${tabId}\u0000${runId}`) return;
    shownRun.current = `${tabId}\u0000${runId}`;
    ++findRevision.current;
    blocks.current = startingBlocks(tabId, runId, set.index);
    pending.current = new Set();
    setSelection(emptySelection);
    setWidths({});
    setViewer(null);
    setFreezeThrough(0);
    setFindOpen(false);
    setFindText("");
    setMatch(null);
    setFindMessage("");
    setOrder((value) => value + 1);
    setMeasuredWidths(minimumColumnWidths(set.columns, set.kinds, [...blocks.current.values()].flat(), base.cellHorizontalPadding!, measure));
    gridRef.current?.scrollTo(0, 0, "both", 0, 0, { hAlign: "start", vAlign: "start" });
  }, [runId, tabId, set.index, set.columns, set.kinds, base.cellHorizontalPadding, measure]);

  // Density, typeface or finished font loading changes the text's real width.
  useLayoutEffect(() => {
    setMeasuredWidths(minimumColumnWidths(set.columns, set.kinds, [...blocks.current.values()].flat(), base.cellHorizontalPadding!, measure));
  }, [set.columns, set.kinds, base.cellHorizontalPadding, measure]);

  const columns = useMemo(
    () =>
      set.columns.map((name, index) => {
        const title = name || "(No column name)";
        const sorted = sort?.column === index;
        return {
          id: String(index),
          title,
          // A width the user dragged wins, however narrow: long values draw cut with an ellipsis.
          width: widths[index] ?? minimumWidths[index],
          themeOverride: sorted ? { bgCell: sortedTint, bgHeader: sortedTint, textHeader: p.fg } : undefined,
        };
      }),
    [set.columns, widths, minimumWidths, sort, sortedTint, p.fg],
  );

  /** The rows on screen are the last Execution's and Rust has already moved on: read none until the new ones show. */
  const outputReplaced = useCallback(() => {
    const tab = useQueries.getState().tabs.find((t) => t.id === tabId);
    return !tab || tab.runId !== runId || tab.outputReplaced === true;
  }, [tabId, runId]);
  const waitForOutput = useCallback(() => {
    if (!outputReplaced()) return false;
    toast.info("A new execution is replacing these results");
    return true;
  }, [outputReplaced]);

  const fetchBlock = useCallback(
    async (block: number) => {
      // Showing the new output resets the grid, which then asks again.
      if (outputReplaced()) return;
      // A run or sort that starts meanwhile replaces both: the rows are then stale.
      const target = blocks.current;
      const inFlight = pending.current;
      if (inFlight.has(block)) return;
      inFlight.add(block);
      try {
        const buffer = await api.resultRows(tabId, set.index, block * BLOCK, BLOCK);
        if (blocks.current !== target) return;
        const rows = decodeWindow(buffer);
        target.set(block, rows);
        // A dropped block is read again when it scrolls back; widths stay as measured.
        evictFarBlocks(target, block);
        // Include every fetched row, even in later blocks: up to the cap, a
        // column never sizes itself narrower than a value it has shown.
        const required = minimumColumnWidths(set.columns, set.kinds, rows, base.cellHorizontalPadding!, measure);
        setMeasuredWidths((current) => mergeColumnWidths(current, required));
        const damaged: { cell: Item }[] = [];
        for (let row = block * BLOCK; row < block * BLOCK + BLOCK; row++) {
          for (let column = 0; column < set.columns.length; column++) damaged.push({ cell: [column, row] });
        }
        gridRef.current?.updateCells(damaged);
      } catch {
        // Tab closed or re-executed meanwhile; the next draw asks again.
      } finally {
        inFlight.delete(block);
      }
    },
    [tabId, set.index, set.columns, set.kinds, base.cellHorizontalPadding, measure, outputReplaced],
  );

  const getCellContent = useCallback(
    ([column, row]: Item): GridCell => {
      const block = Math.floor(row / BLOCK);
      const cached = blocks.current.get(block);
      const cell = cached?.[row - block * BLOCK]?.[column];
      const align = set.kinds[column] === "number" ? "right" : undefined;
      if (!cell) {
        // Not fetched yet, or fetched while this block was still streaming.
        void fetchBlock(block);
        return { kind: GridCellKind.Loading, allowOverlay: false };
      }
      if (cell.kind === CellKind.Null) {
        return {
          kind: GridCellKind.Text,
          data: "NULL",
          displayData: "NULL",
          allowOverlay: false,
          contentAlign: align,
          themeOverride: nullTheme,
        };
      }
      // Kept on the cell: every redraw of it would run the regex again.
      const display = (cell.display ??= displayCellText(cell));
      return { kind: GridCellKind.Text, data: cell.text, displayData: display, allowOverlay: false, contentAlign: align };
    },
    // `order` is a dependency on purpose: a new function makes the grid redraw every cell.
    [fetchBlock, nullTheme, set.kinds, order],
  );

  async function applySort(next: ResultSort) {
    try {
      await requestSort(tabId, runId, set.index, next, async () => {
        if (outputReplaced()) return false;
        await api.resultSort(tabId, set.index, next?.column ?? null, next?.direction ?? "ascending");
        return true;
      });
    } catch (error) {
      if (shownRun.current !== `${tabId}\u0000${runId}`) return;
      toast.error("Sort failed", { description: errorMessage(error) });
    }
  }

  async function sortBy(column: number) {
    if (waitForOutput()) return;
    if (!set.done) {
      toast.info("Wait for the query to finish to sort");
      return;
    }
    // Ascending, descending, then back to the Server's order.
    const chosen = chosenSort(tabId, runId, set.index);
    const next: ResultSort =
      chosen?.column !== column
        ? { column, direction: "ascending" }
        : chosen.direction === "ascending"
          ? { column, direction: "descending" }
          : null;
    await applySort(next);
  }

  const drawCell = useCallback<DrawCellCallback>(
    (args, drawContent) => {
      const { ctx, cell, rect, theme: cellTheme, col } = args;
      // NULL keeps its italic and Loading its skeleton.
      if (cell.kind !== GridCellKind.Text || cell.data === "NULL") {
        drawContent();
        return;
      }
      const numeric = set.kinds[col] === "number";
      const tabular = numeric && !monospace;
      ctx.save();
      ctx.font = `${cellTheme.baseFontStyle} ${cellTheme.fontFamily}`;
      const room = rect.width - cellTheme.cellHorizontalPadding * 2;
      // The grid would clip a long value mid-glyph; cut it with an ellipsis instead.
      const text = fitCached(`${tabular ? "t" : "p"}|${ctx.font}|${room}|${cell.displayData}`, () =>
        fitText(cell.displayData, room, (value) => (tabular ? tabularWidth(ctx, value) : ctx.measureText(value).width)),
      );
      if (text === cell.displayData && !tabular) {
        ctx.restore();
        drawContent();
        return;
      }
      ctx.fillStyle = cellTheme.textDark;
      ctx.textBaseline = "middle";
      const middle = rect.y + rect.height / 2;
      if (tabular) drawTabular(ctx, text, rect.x + rect.width - cellTheme.cellHorizontalPadding, middle);
      else if (numeric) {
        ctx.textAlign = "right";
        ctx.fillText(text, rect.x + rect.width - cellTheme.cellHorizontalPadding, middle);
      } else ctx.fillText(text, rect.x + cellTheme.cellHorizontalPadding, middle);
      ctx.restore();
    },
    [set.kinds, monospace],
  );

  const drawHeader = useCallback<DrawHeaderCallback>(
    (args, drawContent) => {
      const { ctx, rect, column, columnIndex, isHovered, isSelected, theme: headerTheme } = args;
      // Glide also calls this for the row-number corner (index -1), whose title is empty.
      if (columnIndex < 0) {
        drawContent();
        return;
      }
      // A number column's title ends where its right-aligned figures end, so
      // its sort arrow takes the left edge instead.
      const numeric = set.kinds[columnIndex] === "number";
      ctx.save();
      ctx.font = `${headerTheme.headerFontStyle} ${headerTheme.fontFamily}`;
      // Long titles stop with an ellipsis short of the sort arrow.
      const title = fitText(column.title, rect.width - headerTheme.cellHorizontalPadding * 2 - SORT_ZONE, (value) => ctx.measureText(value).width);
      if (numeric || title !== column.title) {
        ctx.fillStyle = isSelected ? headerTheme.textHeaderSelected : headerTheme.textHeader;
        ctx.textAlign = numeric ? "right" : "left";
        ctx.textBaseline = "middle";
        const x = numeric ? rect.x + rect.width - headerTheme.cellHorizontalPadding : rect.x + headerTheme.cellHorizontalPadding;
        ctx.fillText(title, x, rect.y + rect.height / 2);
        ctx.restore();
      } else {
        ctx.restore();
        drawContent();
      }
      const active = sort?.column === columnIndex;
      if (!active && !isHovered) return;
      const x = (numeric ? rect.x : rect.x + rect.width - SORT_ZONE) + (SORT_ZONE - 14) / 2;
      const y = rect.y + (rect.height - 14) / 2;
      const color = isSelected ? p.accentFg : active ? p.accent : withAlpha(p.muted, 0.45);
      drawArrow(ctx, x, y, color, active && sort?.direction === "descending");
    },
    [sort, p.accent, p.accentFg, p.muted, set.kinds],
  );

  // Stable, so a render of the grid's box does not hand Glide new props.
  const onColumnResize = useCallback(
    (_column: GridColumn, width: number, index: number) =>
      setWidths((w) => ({ ...w, [index]: Math.max(width, MIN_COLUMN_WIDTH) })),
    [],
  );
  const onCellActivated = useCallback(([column, row]: Item) => {
    if (!waitForOutput()) setViewer({ row, column });
  }, [waitForOutput]);
  // Glide draws each separator at the top of a row, even beyond the result set.
  const getRowThemeOverride = useCallback(
    (row: number) => (row > set.rows ? EMPTY_ROW_THEME : undefined),
    [set.rows],
  );

  const block = selectedBlock(selection, set.rows, set.columns.length);
  const all = { rows: [[0, set.rows]], columns: [[0, set.columns.length]] } as const;
  const selectedRows = selection.rows.length;
  const allSelected = set.rows > 0 &&
    block?.rows.length === 1 && block.rows[0][0] === 0 && block.rows[0][1] === set.rows &&
    block.columns.length === 1 && block.columns[0][0] === 0 && block.columns[0][1] === set.columns.length;

  async function copy(format: CopyFormat, range = block ?? all) {
    if (waitForOutput()) return;
    try {
      const copied = await api.resultCopy(
        tabId,
        set.index,
        range.rows,
        range.columns,
        format,
      );
      const what = `${plural(copied.rows, "row")} × ${plural(copied.columns, "column")}`;
      const how = { text: "", textWithHeaders: " with headers", markdown: " as Markdown" }[format];
      toast.success(`Copied ${what}${how}`);
    } catch (error) {
      toast.error("Copy failed", { description: errorMessage(error) });
    }
  }

  async function exportMarkdown() {
    const path = await save({
      defaultPath: `result-${set.index + 1}.md`,
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    // Asked again after the dialog: another Execution may have finished meanwhile.
    if (!path || waitForOutput()) return;
    try {
      await api.resultExportMarkdown(tabId, set.index, path);
      toast.success(`Saved ${plural(set.rows, "row")} as Markdown`, { description: path });
    } catch (error) {
      toast.error("Save failed", { description: errorMessage(error) });
    }
  }

  async function exportFile(format: "csv" | "xlsx") {
    const path=await save({defaultPath:`result-${set.index+1}.${format}`,filters:[{name:format==="csv"?"CSV":"Excel",extensions:[format]}]});
    if(!path||waitForOutput())return;
    try {await api.resultExportFile(tabId,set.index,path,format);toast.success(`Saved ${plural(set.rows,"row")} as ${format.toUpperCase()}`,{description:path});}
    catch(error){toast.error("Export failed",{description:errorMessage(error)});}
  }

  function showFind() {
    if (!findOpen) {
      setFindOpen(true);
      return;
    }
    findInput.current?.focus();
    findInput.current?.select();
  }

  function closeFind() {
    ++findRevision.current;
    setFindOpen(false);
    setMatch(null);
    setFindMessage("");
    gridRef.current?.focus();
  }

  function updateFindText(text: string) {
    ++findRevision.current;
    setFindText(text);
    setMatch(null);
    setFindMessage("");
  }

  async function find(backwards: boolean) {
    if (!canFind || finding || waitForOutput()) return;
    const revision = ++findRevision.current;
    setFinding(true);
    try {
      const found = await api.resultFind(tabId, set.index, findText, match, backwards);
      if (findRevision.current !== revision) return;
      setMatch(found);
      setFindMessage(found ? `Row ${found[1] + 1}, column ${found[0] + 1}` : "No matches");
      if (found) {
        // A frozen column is already visible and needs only vertical movement.
        gridRef.current?.scrollTo(found[0], found[1], found[0] < frozenColumns ? "vertical" : "both");
      }
    } catch {
      if (findRevision.current === revision) setFindMessage("Search failed");
    } finally {
      setFinding(false);
    }
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (viewer || !event.currentTarget.contains(event.target as Node)) return;
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      showFind();
      return;
    }
    if (findOpen && event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      closeFind();
      return;
    }
    if (event.target === findInput.current) return;
    if (event.key === "Escape" && (selection.rows.length || selection.current || selection.columns.length)) {
      setSelection(emptySelection);
      return;
    }
    if (!(event.ctrlKey && event.key.toLowerCase() === "c")) return;
    event.preventDefault();
    event.stopPropagation();
    void copy(event.shiftKey ? (event.altKey ? "markdown" : "textWithHeaders") : "text");
  }

  const size = SIZES[density];
  // Keep the same gutter widths Glide uses for row numbers.
  const rowMarkerWidth = set.rows > 10_000 ? 48 : set.rows > 1000 ? 44 : set.rows > 100 ? 36 : 32;
  // Keep some space for horizontal scrolling even after resizing the panel.
  let maxFrozenColumns = 0;
  let freezeSpace = gridWidth - rowMarkerWidth - MIN_COLUMN_WIDTH;
  while (maxFrozenColumns < columns.length - 1 && freezeSpace >= columns[maxFrozenColumns].width) {
    freezeSpace -= columns[maxFrozenColumns++].width;
  }
  const frozenColumns = Math.min(freezeThrough, maxFrozenColumns);
  const canFind = set.done && set.rows > 0 && findText.length > 0;
  const sortedName = sort ? set.columns[sort.column] || "(No column name)" : null;

  function headerAt(clientX: number, clientY: number) {
    const viewport = gridViewport.current?.getBoundingClientRect();
    if (!viewport || clientX < viewport.left + rowMarkerWidth) return null;
    for (let column = 0; column < columns.length; column++) {
      const bounds = gridRef.current?.getBounds(column, -1);
      if (!bounds || clientY < bounds.y || clientY >= bounds.y + bounds.height) continue;
      const x = clientX - bounds.x;
      if (x >= 0 && x < bounds.width) {
        return { column, x, width: bounds.width };
      }
    }
    return null;
  }

  function sortArrowAt(clientX: number, clientY: number): number | null {
    const header = headerAt(clientX, clientY);
    if (!header) return null;
    const { column, x, width } = header;
    // Leave the column resize edges to Glide.
    if (x <= 5 || x >= width - 5) return null;
    const onArrow = set.kinds[column] === "number" ? x <= SORT_ZONE : x >= width - SORT_ZONE;
    return onArrow ? column : null;
  }

  function onGridPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const column = sortArrowAt(event.clientX, event.clientY);
    if (column === null) return;
    sortGesture.current = { column, pointerId: event.pointerId };
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onGridPointerUp(event: React.PointerEvent<HTMLDivElement>) {
    const gesture = sortGesture.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    sortGesture.current = null;
    event.preventDefault();
    event.stopPropagation();
    if (gesture.column === sortArrowAt(event.clientX, event.clientY)) {
      gridRef.current?.focus();
      void sortBy(gesture.column);
    }
  }

  return (
    <>
    <div className="flex h-full flex-col" data-result-grid onKeyDownCapture={onKeyDown}>
      {findOpen && (
        <div role="search" aria-label="Find in results" className="flex flex-wrap items-center gap-1 border-b px-2 py-1">
          <div className="relative w-48">
            <Input
              ref={findInput}
              autoFocus
              aria-label="Find in results"
              placeholder="Find in results"
              className="h-7 pr-8"
              value={findText}
              onChange={(event) => updateFindText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                void find(event.shiftKey);
              }}
            />
            {findText.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Clear search"
                className="absolute right-0.5 top-0.5 text-muted-foreground"
                onClick={() => {
                  updateFindText("");
                  findInput.current?.focus();
                }}
              >
                <X aria-hidden="true" />
              </Button>
            )}
          </div>
          <Button type="button" size="sm" variant="ghost" disabled={!canFind || finding} onClick={() => void find(true)}>Previous</Button>
          <Button type="button" size="sm" variant="ghost" disabled={!canFind || finding} onClick={() => void find(false)}>Next</Button>
          <Button type="button" size="sm" variant="ghost" onClick={closeFind}>Close</Button>
          <span role="status" className="text-xs text-muted-foreground">
            {!set.done ? "Wait for the query to finish" : finding ? "Searching…" : findMessage}
          </span>
        </div>
      )}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={gridViewport}
            className="relative min-h-0 flex-1"
            onContextMenuCapture={(event) => setMenuColumn(headerAt(event.clientX, event.clientY)?.column ?? null)}
            onPointerDownCapture={onGridPointerDown}
            onPointerCancelCapture={() => { sortGesture.current = null; }}
            onPointerUpCapture={onGridPointerUp}
          >
            <DataEditor
              ref={gridRef}
              columns={columns}
              rows={set.rows}
              getRowThemeOverride={getRowThemeOverride}
              getCellContent={getCellContent}
              rowMarkers={{ kind: "clickable-number", headerDisabled: true, width: rowMarkerWidth }}
              rowHeight={size.row}
              headerHeight={size.header}
              width="100%"
              height="100%"
              smoothScrollX
              smoothScrollY
              freezeColumns={frozenColumns}
              highlightRegions={matchHighlight}
              theme={base}
              verticalBorder={false}
              drawHeader={drawHeader}
              drawCell={drawCell}
              gridSelection={selection}
              onGridSelectionChange={setSelection}
              keybindings={KEYBINDINGS}
              minColumnWidth={MIN_COLUMN_WIDTH}
              maxColumnWidth={10_000}
              onColumnResize={onColumnResize}
              onCellActivated={onCellActivated}
            />
            <label
              className="absolute left-0 top-0 z-10 grid cursor-pointer place-items-center has-[:disabled]:cursor-not-allowed"
              style={{ width: rowMarkerWidth, height: size.header }}
            >
              <Checkbox
                aria-label="Select all result rows"
                checked={allSelected}
                disabled={set.rows === 0}
                onCheckedChange={(checked) => setSelection(checked ? {
                  ...emptySelection,
                  rows: CompactSelection.fromSingleSelection([0, set.rows]),
                } : emptySelection)}
              />
            </label>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-72">
          <ContextMenuItem onSelect={() => void copy("text")}>
            Copy <ContextMenuShortcut>Ctrl+C</ContextMenuShortcut>
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void copy("textWithHeaders")}>
            Copy with Headers <ContextMenuShortcut>Ctrl+Shift+C</ContextMenuShortcut>
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void copy("markdown")}>
            Copy as Markdown <ContextMenuShortcut>Ctrl+Shift+Alt+C</ContextMenuShortcut>
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={showFind}>
            Find in Results <ContextMenuShortcut>Ctrl+F</ContextMenuShortcut>
          </ContextMenuItem>
          {menuColumn !== null && (
            <ContextMenuItem
              disabled={menuColumn >= maxFrozenColumns || menuColumn + 1 === frozenColumns}
              onSelect={() => setFreezeThrough(menuColumn + 1)}
            >
              Freeze Columns Through Here
            </ContextMenuItem>
          )}
          {freezeThrough > 0 && <ContextMenuItem onSelect={() => setFreezeThrough(0)}>Unfreeze Columns</ContextMenuItem>}
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => void copy("markdown", all)}>Copy all as Markdown</ContextMenuItem>
          <ContextMenuItem onSelect={() => void exportMarkdown()}>Save as Markdown…</ContextMenuItem>
          <ContextMenuItem disabled={!set.done} onSelect={() => void exportFile("csv")}>Save as CSV…</ContextMenuItem>
          <ContextMenuItem disabled={!set.done} onSelect={() => void exportFile("xlsx")}>Save as Excel…</ContextMenuItem>
          {sort && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={() => void sortBy(sort.column)}>
                {sort.direction === "ascending" ? "Sort descending" : "Clear sort"}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>

      <footer className="flex h-8 shrink-0 items-center gap-3 border-t px-3 text-xs text-muted-foreground">
        <span className="flex items-baseline gap-1" aria-live="polite">
          <Count value={selectedRows || set.rows} className="font-medium text-foreground tabular-nums" />
          <Count value={selectedRows ? "selected" : set.rows === 1 ? "row" : "rows"} />
          {!set.done && <span>so far…</span>}
        </span>
        {selectedRows > 0 && (
          <button
            type="button"
            className="rounded px-1.5 py-0.5 text-foreground hover:bg-accent"
            onClick={() => setSelection(emptySelection)}
          >
            Clear selection
          </button>
        )}
        {sortedName && (
          <span className="ml-auto flex items-center gap-1.5">
            Sorted by <span className="font-medium text-foreground">{sortedName}</span>
            {sort?.direction === "descending" ? "↓" : "↑"}
            <button
              type="button"
              className="rounded px-1.5 py-0.5 text-foreground hover:bg-accent"
              onClick={() => void applySort(null)}
            >
              Clear
            </button>
          </span>
        )}
      </footer>
    </div>

    {viewer && (
      <ValueViewer
        tabId={tabId}
        set={set.index}
        row={viewer.row}
        column={viewer.column}
        columnName={set.columns[viewer.column] ?? ""}
        onClose={() => setViewer(null)}
      />
    )}
    </>
  );
});

/** Text that changes in place: the new value rises in, the old one lifts away. */
function Count({ value, className }: { value: number | string; className?: string }) {
  const reduced = useReducedMotion();
  const text = typeof value === "number" ? value.toLocaleString() : value;
  return (
    <span className={`relative inline-flex overflow-hidden ${className ?? ""}`}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={text}
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: "0.4em", filter: "blur(2px)" }}
          animate={{ opacity: 1, y: "0em", filter: "blur(0px)" }}
          exit={reduced ? { opacity: 0 } : { opacity: 0, y: "-0.4em", filter: "blur(2px)" }}
          transition={{ duration: 0.15, ease: "easeInOut" }}
        >
          {text}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}
