import { beforeEach, describe, expect, it, vi } from "vitest";
import { appliedSort, chosenSort, firstBlock, forgetFirstBlocks, onSortApplied, rememberFirstBlock, requestSort, type ResultSort } from "./results";

const by = (column: number, direction: "ascending" | "descending" = "ascending"): ResultSort => ({ column, direction });
const TAB = "tab";

/** Rust's side: sorts that finish when the test says, and the order they leave. */
function backend() {
  const state = { rows: null as ResultSort, running: 0 };
  const finish: Array<(error?: string) => void> = [];
  const apply = (sort: ResultSort) => () => {
    state.running++;
    return new Promise<boolean>((resolve, reject) => {
      finish.push((error) => {
        state.running--;
        if (error) return reject(error);
        state.rows = sort;
        resolve(true);
      });
    });
  };
  return { state, finish, sort: (sort: ResultSort, run = 1) => requestSort(TAB, run, 0, sort, apply(sort)) };
}

beforeEach(() => forgetFirstBlocks(TAB));

describe("sorting a Result Set", () => {
  it("applies one sort at a time and skips the choices replaced meanwhile", async () => {
    const rust = backend();
    const first = rust.sort(by(0));
    await vi.waitFor(() => expect(rust.finish).toHaveLength(1));
    const all = [first, rust.sort(by(1)), rust.sort(by(2))];
    expect(chosenSort(TAB, 1, 0)).toEqual(by(2));
    expect(appliedSort(TAB, 1, 0)).toBeNull();
    rust.finish[0]();
    await vi.waitFor(() => expect(rust.finish).toHaveLength(2));
    expect(rust.state.running).toBe(1);
    // In between, the header still names the order the rows have.
    expect(appliedSort(TAB, 1, 0)?.sort).toEqual(rust.state.rows);
    rust.finish[1]();
    await Promise.all(all);
    expect(rust.finish).toHaveLength(2);
    expect(rust.state.rows).toEqual(by(2));
    expect(appliedSort(TAB, 1, 0)?.sort).toEqual(by(2));
  });

  it("keeps the last applied sort when the next one fails, and can sort again", async () => {
    const rust = backend();
    const heard = vi.fn();
    const stop = onSortApplied(heard);
    const first = rust.sort(by(0));
    await vi.waitFor(() => expect(rust.finish).toHaveLength(1));
    const second = rust.sort(null);
    rust.finish[0]();
    await first;
    await vi.waitFor(() => expect(rust.finish).toHaveLength(2));
    rust.finish[1]("Result set expired");
    await expect(second).rejects.toBe("Result set expired");
    expect(appliedSort(TAB, 1, 0)?.sort).toEqual(by(0));
    expect(chosenSort(TAB, 1, 0)).toEqual(by(0));
    const third = rust.sort(null);
    await vi.waitFor(() => expect(rust.finish).toHaveLength(3));
    rust.finish[2]();
    await third;
    // Back to the Server's order is a sort applied too: the rows changed.
    expect(appliedSort(TAB, 1, 0)).toEqual({ run: 1, sort: null });
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
  });

  it("belongs to one run, and leaves nothing behind for a closed tab", async () => {
    const rust = backend();
    const sorting = rust.sort(by(0));
    await vi.waitFor(() => expect(rust.finish).toHaveLength(1));
    forgetFirstBlocks(TAB);
    rust.finish[0]();
    await sorting;
    expect(appliedSort(TAB, 1, 0)).toBeNull();

    rememberFirstBlock(TAB, 2, 0, []);
    const next = rust.sort(by(1), 2);
    await vi.waitFor(() => expect(rust.finish).toHaveLength(2));
    rust.finish[1]();
    await next;
    // The rows read before the sort are not the first ones any more.
    expect(firstBlock(TAB, 2, 0)).toBeUndefined();
    expect(appliedSort(TAB, 1, 0)).toBeNull();
    expect(appliedSort(TAB, 3, 0)).toBeNull();
    expect(appliedSort(TAB, 2, 0)?.sort).toEqual(by(1));
  });
});
