import { beforeEach, expect, it, vi } from "vitest";

const saveFolder = vi.fn<() => Promise<string | null>>();
const native = vi.fn(async (_options: { defaultPath?: string }) => null);
vi.mock("@/lib/api", () => ({ api: { saveFolder } }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: native }));

const { save } = await import("@/lib/save-dialog");

beforeEach(() => vi.clearAllMocks());

it("starts outside the AppImage's own folder when Rust names one", async () => {
  saveFolder.mockResolvedValue("/home/user");
  await save({ defaultPath: "Query 1.sql", filters: [] });
  expect(native).toHaveBeenCalledWith({ defaultPath: "/home/user/Query 1.sql", filters: [] });
});

it("leaves the choice of folder to the system otherwise", async () => {
  saveFolder.mockResolvedValue(null);
  await save({ defaultPath: "Query 1.sql" });
  expect(native).toHaveBeenCalledWith({ defaultPath: "Query 1.sql" });
});

it("keeps the folder of a file that already has one", async () => {
  saveFolder.mockResolvedValue("/home/user");
  for (const defaultPath of ["/srv/sql/a.sql", "C:\\sql\\a.sql"]) {
    await save({ defaultPath });
    expect(native).toHaveBeenLastCalledWith({ defaultPath });
  }
});
