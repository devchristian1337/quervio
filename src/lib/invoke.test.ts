import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri }));

const { invoke } = await import("@/lib/invoke");
const { useComponents } = await import("@/stores/components");

const REQUIRED = "MICROSOFT_TERMS_REQUIRED: Accept the terms first.";
let accepted = false;
const ran: string[] = [];

beforeEach(() => {
  accepted = false;
  ran.length = 0;
  tauri.mockReset().mockImplementation(async (command: string, args?: { id?: string }) => {
    if (command === "microsoft_terms") return { id: "v1", accepted, texts: [] };
    if (command === "microsoft_terms_accept") {
      expect(args?.id).toBe("v1");
      accepted = true;
      return null;
    }
    if (command === "broken") throw "Login failed.";
    if (!accepted) throw REQUIRED;
    ran.push(command);
    return "done";
  });
});

const asked = () => vi.waitFor(() => expect(useComponents.getState().terms).not.toBeNull());

describe("commands that start the Microsoft bridge", () => {
  it("run once the terms are accepted, asked a single time for tabs restored together", async () => {
    const both = Promise.all([invoke("query_open"), invoke("management_bridge")]);
    await asked();
    await new Promise((resolve) => setTimeout(resolve));
    useComponents.getState().terms?.resolve(true);
    expect(await both).toEqual(["done", "done"]);
    expect(useComponents.getState().terms).toBeNull();
    expect(ran).toHaveLength(2);
  });

  it("do not run when the terms are declined, and ask again the next time", async () => {
    const first = invoke("management_bridge");
    await asked();
    useComponents.getState().terms?.resolve(false);
    await expect(first).rejects.toMatch(/not accepted.*Try again/);
    expect(ran).toEqual([]);

    const second = invoke("management_bridge");
    await asked();
    useComponents.getState().terms?.resolve(true);
    expect(await second).toBe("done");
  });

  it("pass on every other error", async () => {
    await expect(invoke("broken")).rejects.toBe("Login failed.");
    expect(useComponents.getState().terms).toBeNull();
  });
});
