import { describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { byGroup, groupNames, newConnection, transportWarning, useConnections } from "@/stores/connections";

describe("newConnection", () => {
  it("checks the server certificate by default", () => {
    const connection = newConnection();
    expect(connection.encrypt).toBe("mandatory");
    expect(connection.trustServerCertificate).toBe(false);
    expect(transportWarning(connection)).toBeNull();
  });
});

describe("transportWarning", () => {
  it("warns when the certificate is trusted without Strict", () => {
    expect(transportWarning({ encrypt: "mandatory", trustServerCertificate: true })).toMatchObject({
      label: "Certificate not verified",
      detail: expect.stringMatching(/not checked/),
    });
  });

  it("does not warn under Strict, which ignores the trust flag", () => {
    expect(transportWarning({ encrypt: "strict", trustServerCertificate: true })).toBeNull();
  });

  it("warns that Optional encryption can be stripped", () => {
    expect(transportWarning({ encrypt: "optional", trustServerCertificate: false })).toMatchObject({
      label: "Encryption can be turned off",
      detail: expect.stringMatching(/turned off/),
    });
  });
});

describe("byGroup", () => {
  const connection = (name: string, group: string | null) => ({ ...newConnection(), id: name, name, server: name, group });

  it("keeps empty saved groups, sorted and available as destinations", () => {
    const connections = [connection("srv", "Beta")];
    expect(byGroup(connections, ["Empty", "Beta"]).map((g) => [g.group, g.connections.length])).toEqual([
      ["Beta", 1], ["Empty", 0],
    ]);
    expect(groupNames([], ["Empty", "Beta", "Beta"])).toEqual(["Beta", "Empty"]);
  });

  it("lists the groups by name, then the connections in none, each by name", () => {
    const groups = byGroup([
      connection("Zeta", null),
      connection("srv 10", "Camilliani"),
      connection("alpha", null),
      connection("srv 9", "Camilliani"),
      connection("Ricoveri", "aurelia"),
    ]);
    expect(groups.map((g) => [g.group, g.connections.map((c) => c.name)])).toEqual([
      ["aurelia", ["Ricoveri"]],
      ["Camilliani", ["srv 9", "srv 10"]],
      [null, ["alpha", "Zeta"]],
    ]);
  });
});

describe("deleting a connection", () => {
  it("shows what is really saved when Rust reports an error after removing it", async () => {
    const kept = { ...newConnection(), id: "kept" };
    useConnections.setState({ connections: [{ ...newConnection(), id: "gone" }, kept], groups: [] });
    vi.spyOn(api, "deleteConnection").mockRejectedValueOnce("The connection was deleted, but not its saved password.");
    vi.spyOn(api, "listConnections").mockResolvedValueOnce([kept]);
    vi.spyOn(api, "listConnectionGroups").mockResolvedValueOnce([]);
    await expect(useConnections.getState().remove("gone")).rejects.toContain("was deleted");
    expect(useConnections.getState().connections).toEqual([kept]);
    vi.restoreAllMocks();
  });
});
