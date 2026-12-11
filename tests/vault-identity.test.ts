import { describe, expect, it } from "vitest";

import { VaultGuard, serverVaultName, vaultMismatchWarning } from "../src/vault-identity";

/** A realistic `index_status` payload, shortened. */
const status = (name: string) =>
  JSON.stringify({
    vault_name: name,
    file_count: 43,
    chunk_count: 210,
    bm25_ready: true,
    semantic_ready: true,
  });

describe("serverVaultName", () => {
  it("reads vault_name from an index_status payload", () => {
    expect(serverVaultName(status("test-vault"))).toBe("test-vault");
  });

  it("returns null rather than throwing on anything unreadable", () => {
    expect(serverVaultName("No results found.")).toBeNull();
    expect(serverVaultName("")).toBeNull();
    expect(serverVaultName(JSON.stringify({ file_count: 43 }))).toBeNull();
    expect(serverVaultName(JSON.stringify({ vault_name: "  " }))).toBeNull();
  });
});

describe("vaultMismatchWarning", () => {
  it("names both vaults when the endpoint serves a different one", () => {
    // The exact case that bit: a second vault left on the default port 9000.
    expect(vaultMismatchWarning("test-vault", "notes")).toBe(
      'Results are from the "test-vault" vault, not "notes"',
    );
  });

  it("stays quiet when the vault matches", () => {
    expect(vaultMismatchWarning("notes", "notes")).toBeNull();
    expect(vaultMismatchWarning("Notes", "  notes ")).toBeNull();
  });

  it("stays quiet when it cannot tell", () => {
    // `[vault] name` is optional and user-settable, so an unknown name is not
    // evidence of a mismatch.
    expect(vaultMismatchWarning(null, "notes")).toBeNull();
    expect(vaultMismatchWarning("notes", "")).toBeNull();
  });
});

describe("VaultGuard", () => {
  it("checks once and caches the verdict", async () => {
    let calls = 0;
    const guard = new VaultGuard(async () => {
      calls += 1;
      return status("test-vault");
    }, "notes");

    expect(await guard.check()).toMatch(/test-vault/);
    expect(await guard.check()).toMatch(/test-vault/);
    expect(calls).toBe(1);
  });

  it("re-checks after a reset, because the endpoint may have changed", async () => {
    let name = "test-vault";
    const guard = new VaultGuard(async () => status(name), "notes");

    expect(await guard.check()).toMatch(/test-vault/);
    name = "notes";
    guard.reset();
    expect(await guard.check()).toBeNull();
  });

  it("never turns a server failure into a mismatch warning", async () => {
    const guard = new VaultGuard(async () => {
      throw new Error("Can't reach obsearch at http://127.0.0.1:9000/mcp");
    }, "notes");

    expect(await guard.check()).toBeNull();
  });
});
