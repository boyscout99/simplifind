import { afterEach, describe, expect, it, vi } from "vitest";

import { validateEndpoint } from "../src/endpoint";
import {
  ObsearchClient,
  ObsearchEndpointOccupied,
  ObsearchUnauthorized,
  ObsearchUnreachable,
  parseRpcBody,
} from "../src/mcp-client";

describe("validateEndpoint", () => {
  it("accepts loopback endpoints, in every form one gets written", () => {
    for (const endpoint of [
      "http://127.0.0.1:9000/mcp",
      "http://localhost:9000/mcp",
      "http://LOCALHOST:9000/mcp",
      "http://127.0.0.2:9000/mcp",
      "http://[::1]:9000/mcp",
      "https://127.0.0.1:9000/mcp",
    ]) {
      expect(validateEndpoint(endpoint), endpoint).toEqual({ valid: true, loopback: true });
    }
  });

  it("accepts endpoints that leave the machine, but flags them", () => {
    for (const endpoint of [
      "http://192.168.1.50:9000/mcp",
      "http://10.0.0.4:9000/mcp",
      "https://notes.example.com/mcp",
      // Close enough to loopback to be worth pinning: it is not in 127/8.
      "http://128.0.0.1:9000/mcp",
    ]) {
      const check = validateEndpoint(endpoint);
      expect(check.valid, endpoint).toBe(true);
      expect(check.loopback, endpoint).toBe(false);
    }
  });

  it("rejects schemes this client does not speak", () => {
    for (const endpoint of ["file:///etc/passwd", "javascript:alert(1)", "ftp://127.0.0.1/mcp"]) {
      expect(validateEndpoint(endpoint).valid, endpoint).toBe(false);
    }
  });

  it("rejects anything that is not a URL, with a reason worth showing", () => {
    for (const endpoint of ["", "   ", "127.0.0.1:9000", "not a url"]) {
      const check = validateEndpoint(endpoint);
      expect(check.valid, endpoint).toBe(false);
      expect(check.reason, endpoint).toBeTruthy();
    }
  });
});

describe("parseRpcBody", () => {
  it("reads a plain JSON body", () => {
    const payload = parseRpcBody('{"jsonrpc":"2.0","id":2,"result":{"content":[]}}');
    expect(payload?.result?.content).toEqual([]);
  });

  it("reads the SSE frame shape FastMCP answers with by default", () => {
    const body =
      "event: message\n" +
      'data: {"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"hi"}]}}\n\n';

    expect(parseRpcBody(body)?.result?.content?.[0].text).toBe("hi");
  });

  it("takes the last data frame when several arrive", () => {
    const body = ['data: {"result":{"content":[{"type":"text","text":"old"}]}}', "", 'data: {"result":{"content":[{"type":"text","text":"new"}]}}'].join("\n");

    expect(parseRpcBody(body)?.result?.content?.[0].text).toBe("new");
  });

  it("reads the server's version out of an initialize result", () => {
    const body =
      '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18",' +
      '"serverInfo":{"name":"obsearch","version":"0.1.0rc3"}}}';

    expect(parseRpcBody(body)?.result?.serverInfo?.version).toBe("0.1.0rc3");
  });

  it("reads the version from the SSE shape the handshake actually arrives in", () => {
    const body =
      "event: message\n" +
      'data: {"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"obsearch","version":"0.1.0rc3"}}}\n\n';

    expect(parseRpcBody(body)?.result?.serverInfo?.version).toBe("0.1.0rc3");
  });

  it("has no version for a server that sends no serverInfo, rather than throwing", () => {
    const body = '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}';

    expect(parseRpcBody(body)?.result?.serverInfo?.version).toBeUndefined();
  });

  it("returns null for an empty or unreadable body", () => {
    expect(parseRpcBody("")).toBeNull();
    expect(parseRpcBody("   ")).toBeNull();
    expect(parseRpcBody("{not json")).toBeNull();
  });
});

describe("ObsearchClient authentication", () => {
  const ENDPOINT = "http://127.0.0.1:9010/mcp";

  /** Stand in for the server: record each request's headers, answer with `status`. */
  function fakeServer(status: (headers: Headers) => number) {
    const seen: Headers[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const headers = new Headers(init?.headers);
      seen.push(headers);
      const code = status(headers);
      if (code !== 200) return new Response("unauthorized", { status: code });
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result =
        body.method === "initialize"
          ? { serverInfo: { name: "obsearch", version: "0.1.0" } }
          : { content: [{ type: "text", text: "{}" }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
        status: 200,
        headers: { "mcp-session-id": "s1" },
      });
    });
    return { seen, spy };
  }

  afterEach(() => vi.restoreAllMocks());

  it("sends the token as a bearer header on every request", async () => {
    const { seen } = fakeServer(() => 200);
    await new ObsearchClient(ENDPOINT, "a".repeat(32)).indexStatus();

    expect(seen.length).toBeGreaterThan(0);
    for (const headers of seen) {
      expect(headers.get("authorization")).toBe(`Bearer ${"a".repeat(32)}`);
    }
  });

  it("sends no Authorization header without a token", async () => {
    const { seen } = fakeServer(() => 200);
    await new ObsearchClient(ENDPOINT).indexStatus();

    for (const headers of seen) expect(headers.has("authorization")).toBe(false);
  });

  it("reports a rejected token as such, without retrying", async () => {
    const { seen } = fakeServer(() => 401);
    const client = new ObsearchClient(ENDPOINT, "wrong-token-wrong-token");

    await expect(client.indexStatus()).rejects.toBeInstanceOf(ObsearchUnauthorized);
    // A retry with a fresh session would present the same token: one request only.
    expect(seen).toHaveLength(1);
  });

  it("opens a fresh session after the token changes", async () => {
    const good = "b".repeat(32);
    const { seen } = fakeServer((headers) =>
      headers.get("authorization") === `Bearer ${good}` ? 200 : 401,
    );
    const client = new ObsearchClient(ENDPOINT, "c".repeat(32));
    await expect(client.indexStatus()).rejects.toBeInstanceOf(ObsearchUnauthorized);

    client.setToken(good);
    await expect(client.indexStatus()).resolves.toBe("{}");
    // The second call re-ran the handshake rather than reusing a session.
    expect(seen.slice(1).some((h) => !h.has("mcp-session-id"))).toBe(true);
  });
});

describe("ObsearchClient request ids", () => {
  afterEach(() => vi.restoreAllMocks());

  it("never sends two requests with the same id, even when they overlap", async () => {
    // The server keys each reply stream by request id within a session, so a
    // shared id lets one overlapping call steal the other's answer and leave
    // it hanging. That was the settings tab stuck on "Reading the index status…".
    const ids: number[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      ids.push(body.id);
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "{}" }] } }),
        { status: 200, headers: { "mcp-session-id": "s1" } },
      );
    });
    const client = new ObsearchClient("http://127.0.0.1:9010/mcp");

    await client.indexStatus();
    await Promise.all([client.indexStatus(), client.noteLinks("a.md"), client.reindexProgress()]);

    expect(ids.length).toBeGreaterThanOrEqual(5);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("ObsearchClient logging", () => {
  afterEach(() => vi.restoreAllMocks());

  /** A server that answers every call, after optionally forgetting the session once. */
  function server(forgetOnce: boolean) {
    let forgot = !forgetOnce;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (body.method === "tools/call" && !forgot) {
        forgot = true;
        return new Response("session gone", { status: 404 });
      }
      const result =
        body.method === "initialize"
          ? { serverInfo: { name: "obsearch", version: "0.1.0" } }
          : { content: [{ type: "text", text: "no results" }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
        status: 200,
        headers: { "mcp-session-id": "secret-session-id" },
      });
    });
  }

  it("logs a search without the query text or folder", async () => {
    server(false);
    const lines: string[] = [];
    const client = new ObsearchClient("http://127.0.0.1:9010/mcp", null, (_level, message) =>
      lines.push(message),
    );

    await client.searchVault("sourdough starter", 10, "Recipes/");

    const text = lines.join("\n");
    expect(text).toContain("search_vault query=<17 chars> top_k=10 verbose=true folder=<8 chars> → ok");
    expect(text).toContain("server version: 0.1.0");
    expect(text).not.toContain("sourdough");
    expect(text).not.toContain("Recipes");
    // The session id is a credential for as long as the session lives.
    expect(text).not.toContain("secret-session-id");
  });

  it("logs a 404 and the retry it causes", async () => {
    server(true);
    const lines: string[] = [];
    const client = new ObsearchClient("http://127.0.0.1:9010/mcp", null, (_level, message) =>
      lines.push(message),
    );

    await expect(client.indexStatus()).resolves.toBe("no results");

    expect(lines).toContain("tools/call: HTTP 404");
    expect(lines.some((l) => l.includes("session stale") && l.includes("retrying"))).toBe(true);
    expect(lines.some((l) => /^index_status → ok \d+ B in \d+ ms$/.test(l))).toBe(true);
  });

  it("reports a 404 to initialize as another program on the port, without retrying", async () => {
    // No session was sent, so nothing can have gone stale: whatever answered is
    // not obsearch. This is what a foreign server on 127.0.0.1:9000 looks like.
    let posts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      posts += 1;
      return new Response("Not Found", { status: 404 });
    });
    const client = new ObsearchClient("http://127.0.0.1:9010/mcp");

    const failure = client.indexStatus();
    await expect(failure).rejects.toBeInstanceOf(ObsearchEndpointOccupied);
    // Still an "unreachable" to every view that only knows that class.
    await expect(failure).rejects.toBeInstanceOf(ObsearchUnreachable);
    expect(posts).toBe(1);
  });

  it("logs a tool error by length, not by its text", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result =
        body.method === "initialize"
          ? {}
          : { isError: true, content: [{ type: "text", text: "no note Recipes/Sourdough.md" }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
        status: 200,
        headers: { "mcp-session-id": "s1" },
      });
    });
    const lines: string[] = [];
    const client = new ObsearchClient("http://127.0.0.1:9010/mcp", null, (_level, message) =>
      lines.push(message),
    );

    await expect(client.noteLinks("Recipes/Sourdough.md")).rejects.toThrow();

    const text = lines.join("\n");
    expect(text).toContain("note_links path=<20 chars> → ObsearchToolError <28 chars>");
    expect(text).not.toContain("Sourdough");
  });
});
