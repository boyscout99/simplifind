import { describe, expect, it } from "vitest";

import {
  MIN_TOKEN_LENGTH,
  TOKEN_SECRET_ID,
  generateToken,
  getOrCreateToken,
  tokenProblem,
  type TokenStore,
} from "../src/token";

function memoryStore(initial: Record<string, string> = {}): TokenStore & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getSecret: (id) => data[id] ?? null,
    setSecret: (id, secret) => {
      data[id] = secret;
    },
  };
}

describe("generateToken", () => {
  it("is long enough for obsearch and safe in a header and a shell", () => {
    const token = generateToken();
    expect(token.length).toBeGreaterThanOrEqual(MIN_TOKEN_LENGTH);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(tokenProblem(token)).toBeNull();
  });

  it("is different every time", () => {
    expect(generateToken()).not.toBe(generateToken());
  });
});

describe("tokenProblem", () => {
  it("rejects what obsearch would refuse to start with", () => {
    expect(tokenProblem("")).toBeTruthy();
    expect(tokenProblem("   ")).toBeTruthy();
    expect(tokenProblem("short")).toBeTruthy();
    expect(tokenProblem("has a space in the middle")).toBeTruthy();
  });

  it("accepts sixteen characters, matching the server's floor", () => {
    expect(tokenProblem("a".repeat(MIN_TOKEN_LENGTH))).toBeNull();
  });
});

describe("getOrCreateToken", () => {
  it("generates and stores a token the first time", () => {
    const store = memoryStore();
    const token = getOrCreateToken(store);
    expect(store.data[TOKEN_SECRET_ID]).toBe(token);
  });

  it("returns the stored token on every later call", () => {
    const store = memoryStore();
    const first = getOrCreateToken(store);
    expect(getOrCreateToken(store)).toBe(first);
  });

  it("replaces a stored value obsearch would reject", () => {
    const store = memoryStore({ [TOKEN_SECRET_ID]: "tiny" });
    const token = getOrCreateToken(store);
    expect(token).not.toBe("tiny");
    expect(tokenProblem(token)).toBeNull();
  });
});
