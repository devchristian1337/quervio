// Decodes the row windows sent by quervio_core::results::ResultSet::window.
export const enum CellKind {
  Text = 0,
  Null = 1,
  /** Text cut to a preview; the full value is fetched on demand. */
  Preview = 2,
}

export interface Cell {
  kind: CellKind;
  text: string;
  /** The grid's one-line form of `text`, kept once worked out (ResultGrid). */
  display?: string;
}

const decoder = new TextDecoder();

export function decodeWindow(buffer: ArrayBuffer): Cell[][] {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const rowCount = view.getUint32(0, true);
  const columnCount = view.getUint32(4, true);
  let offset = 8;
  const rows: Cell[][] = [];
  for (let r = 0; r < rowCount; r++) {
    const row: Cell[] = new Array(columnCount);
    for (let c = 0; c < columnCount; c++) {
      const kind = bytes[offset] as CellKind;
      const length = view.getUint32(offset + 1, true);
      offset += 5;
      row[c] = { kind, text: length ? decoder.decode(bytes.subarray(offset, offset + length)) : "" };
      offset += length;
    }
    rows.push(row);
  }
  return rows;
}

/** Rows a grid reads from Rust at a time. */
export const ROW_BLOCK = 200;

// The first block of each Result Set of a quick Execution, read before its
// output is shown so the grid draws rows in its first frame. Keyed by tab and
// Result Set, for one run: a later run, a sort or the tab's close drops it.
const firstBlocks = new Map<string, { run: number; rows: Cell[][] }>();
const key = (tabId: string, index: number) => `${tabId}\u0000${index}`;

export function rememberFirstBlock(tabId: string, run: number, index: number, rows: Cell[][]) {
  firstBlocks.set(key(tabId, index), { run, rows });
}

export function firstBlock(tabId: string, run: number, index: number): Cell[][] | undefined {
  const entry = firstBlocks.get(key(tabId, index));
  return entry?.run === run ? entry.rows : undefined;
}

export function forgetFirstBlocks(tabId: string) {
  for (const k of firstBlocks.keys()) if (k.startsWith(`${tabId}\u0000`)) firstBlocks.delete(k);
  for (const k of sorts.keys()) if (k.startsWith(`${tabId}\u0000`)) sorts.delete(k);
  for (const k of requests.keys()) if (k.startsWith(`${tabId}\u0000`)) requests.delete(k);
}

// The sort the Session applied to a Result Set of one run. It lives here, not
// in the grid: the grid can be mounted again (another tab, the Messages view)
// while Rust still sorts, and must then show the order its rows are really in.
export type ResultSort = { column: number; direction: "ascending" | "descending" } | null;
/** A new object at each sort applied, "back to the Server's order" included. */
export interface AppliedSort {
  run: number;
  sort: ResultSort;
}
interface SortRequest extends AppliedSort {
  done: Promise<void>;
}
const sorts = new Map<string, AppliedSort>();
/** The last sort asked for and not applied yet. */
const requests = new Map<string, SortRequest>();
const listeners = new Set<() => void>();

/** For useSyncExternalStore, with `appliedSort` as the snapshot. */
export function onSortApplied(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function appliedSort(tabId: string, run: number, index: number): AppliedSort | null {
  const entry = sorts.get(key(tabId, index));
  return entry?.run === run ? entry : null;
}

/** The sort the user last chose, applied or on its way: what the next click on a header follows. */
export function chosenSort(tabId: string, run: number, index: number): ResultSort {
  const request = requests.get(key(tabId, index));
  return (request?.run === run ? request : appliedSort(tabId, run, index))?.sort ?? null;
}

/**
 * Sorts a Result Set, one sort at a time: two at once could finish in either
 * order in Rust, leaving the rows in one order under the other's header. A
 * choice replaced before its turn is never applied. `apply` runs the sort and
 * returns false when the Result Set is no longer there to sort.
 */
export function requestSort(tabId: string, run: number, index: number, sort: ResultSort, apply: () => Promise<boolean>): Promise<void> {
  const k = key(tabId, index);
  const previous = requests.get(k)?.done ?? Promise.resolve();
  const request: SortRequest = { run, sort, done: Promise.resolve() };
  const result = previous.then(async () => {
    if (requests.get(k) !== request || !(await apply())) return;
    // A tab closed or executed again meanwhile has nothing to remember.
    if (!requests.has(k)) return;
    firstBlocks.delete(k);
    sorts.set(k, { run, sort });
    for (const listener of [...listeners]) listener();
  });
  request.done = result.catch(() => {}).then(() => {
    if (requests.get(k) === request) requests.delete(k);
  });
  requests.set(k, request);
  return result;
}
