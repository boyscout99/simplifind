/**
 * Minimal MCP-over-HTTP client for obsearch.
 *
 * Transport only — no Obsidian UI code lives here, and nothing in here knows
 * what a search result looks like. Callers get raw tool text and hand it to
 * `parse.ts`.
 *
 * Why hand-rolled rather than `@modelcontextprotocol/sdk`: the SDK's
 * `StreamableHTTPClientTransport` uses global `fetch`, which in Obsidian's
 * renderer sends `Origin: app://obsidian.md`. obsearch enables the MCP SDK's
 * DNS-rebinding protection (`allowed_origins` is derived from `allowed_hosts`),
 * so that request is rejected with 421 — and obsearch sends no CORS headers, so
 * Electron would block the reply even if it were not. Obsidian's `requestUrl`
 * issues the request from the main process: no `Origin`, no preflight, no CORS.
 */

import { requestUrl } from "obsidian";

import { noLog, redactArgs, type LogFn } from "./debug-log";
import { validateEndpoint } from "./endpoint";
import { ObsearchEndpointOccupied, ObsearchUnreachable } from "./errors";
import { ObsearchUnauthorized } from "./token";

export { ObsearchEndpointOccupied, ObsearchUnauthorized, ObsearchUnreachable };

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_NAME = "obsearch-obsidian";
/** Injected at build time from package.json (esbuild/vitest `define`). */
declare const __PLUGIN_VERSION__: string;
const CLIENT_VERSION = __PLUGIN_VERSION__;

/** Thrown when the server is reachable but the tool call itself failed. */
export class ObsearchToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ObsearchToolError";
  }
}

export interface JsonRpcResponse {
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    /** Present on an `initialize` reply: what the server says it is. */
    serverInfo?: { name?: string; version?: string };
  };
  error?: { code: number; message: string };
}

/** Thrown when the endpoint setting is not something this client will send a request to. */
export class ObsearchEndpointInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ObsearchEndpointInvalid";
  }
}

/** Marks a failure as worth one retry with a fresh session (expired session, dropped connection). */
class SessionStale extends Error {}

export class ObsearchClient {
  private sessionId: string | null = null;
  /** The version the server reported at handshake, or null if it has not said. */
  private serverVersion: string | null = null;
  /** Set when the current endpoint failed validation; every request refuses until it changes. */
  private rejected: string | null;
  /**
   * The next JSON-RPC request id. Never reused, and never reset with the session.
   *
   * The server routes each reply by request id within a session
   * (`_request_streams[request_id]` in the MCP SDK). Two overlapping calls that
   * share an id — the freshness fetch, the vault check and the related view all
   * fire as the server comes up — overwrite each other's reply stream: one POST
   * gets the wrong answer and the other waits forever, since `requestUrl` has
   * no timeout. The server sits idle while the plugin says "Reading…".
   */
  private nextRequestId = 1;

  /**
   * @param token Sent as `Authorization: Bearer <token>` on every request. A
   *   server started without `OBSEARCH_TOKEN` ignores the header, so sending it
   *   to one costs nothing.
   * @param log Where requests, their timing and their failures are recorded.
   *   Arguments are logged through `redactArgs`, so no query or path reaches it.
   */
  constructor(
    private endpoint: string,
    private token: string | null = null,
    private log: LogFn = noLog,
  ) {
    this.rejected = endpointProblem(endpoint);
  }

  /** Use a different access token, dropping the session opened with the old one. */
  setToken(token: string | null) {
    if (token === this.token) return;
    this.token = token;
    this.sessionId = null;
  }

  /** Point the client at a new endpoint, dropping any session bound to the old one. */
  setEndpoint(endpoint: string) {
    if (endpoint === this.endpoint) return;
    this.endpoint = endpoint;
    this.sessionId = null;
    // A version belongs to the server that reported it. Keeping it here would
    // caption the new endpoint with the old server's build.
    this.serverVersion = null;
    this.rejected = endpointProblem(endpoint);
  }

  /**
   * What the server called itself at handshake, or null before the first call.
   *
   * A server built before obsearch set this reports the MCP library's version
   * instead of its own — the value is the server's word, not a guarantee.
   */
  getServerVersion(): string | null {
    return this.serverVersion;
  }

  /**
   * `search_vault` — returns obsearch's formatted text for `parseSearchResults`.
   *
   * `folder` restricts the search to one vault subtree. It is left out of the
   * arguments entirely when unset rather than sent as null, because obsearch
   * distinguishes "no filter" from "a filter that matches nothing".
   */
  async searchVault(query: string, topK: number, folder?: string): Promise<string> {
    const args: Record<string, unknown> = { query, top_k: topK, verbose: true };
    if (folder) args.folder = folder;
    return this.callTool("search_vault", args);
  }

  /** `note_links` — returns obsearch's formatted text for `parseNoteLinks`. */
  async noteLinks(path: string): Promise<string> {
    return this.callTool("note_links", { path });
  }

  /** `index_status` — returns a JSON string describing the index behind this server. */
  async indexStatus(): Promise<string> {
    return this.callTool("index_status", {});
  }

  /**
   * `reindex_vault` — rebuilds the index in place, returning the server's JSON report.
   *
   * The request stays open for the whole rebuild — minutes, on a large vault
   * with a remote embedding backend — and there is no timeout to set
   * (`RequestUrlParam` has none). The server runs the rebuild off its event
   * loop, so {@link reindexProgress} can be polled alongside this call.
   */
  async reindexVault(): Promise<string> {
    return this.callTool("reindex_vault", {});
  }

  /**
   * `reindex_progress` — how far the running rebuild has got, as JSON.
   *
   * Polling rather than in-band notifications, and not by choice: `requestUrl`
   * buffers the whole response before returning it, and `parseRpcBody` keeps
   * only the last SSE frame — so a `notifications/progress` stream is
   * unreadable through this transport by construction.
   */
  async reindexProgress(): Promise<string> {
    return this.callTool("reindex_progress", {});
  }

  /**
   * Call a tool, establishing a session first if there isn't one.
   *
   * Retries exactly once: a session that the server has forgotten (404) or a
   * connection that dropped is indistinguishable from the server having been
   * restarted, which is the common case during development. A second failure
   * is reported rather than retried.
   */
  private async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const call = redactArgs(name, args);
    const startedAt = Date.now();
    try {
      const text = await this.callToolWithRetry(name, args, call);
      this.log("debug", `${call} → ok ${byteLength(text)} B in ${Date.now() - startedAt} ms`);
      return text;
    } catch (error) {
      this.log("warn", `${call} → ${describeError(error)} after ${Date.now() - startedAt} ms`);
      throw error;
    }
  }

  private async callToolWithRetry(
    name: string,
    args: Record<string, unknown>,
    call: string,
  ): Promise<string> {
    try {
      return await this.attemptToolCall(name, args);
    } catch (error) {
      if (!(error instanceof SessionStale)) throw error;
      this.log("info", `${call}: session stale (${error.message || "no detail"}), retrying with a fresh session`);
      this.sessionId = null;
      try {
        return await this.attemptToolCall(name, args);
      } catch (retryError) {
        if (retryError instanceof SessionStale) {
          throw new ObsearchUnreachable(this.endpoint, retryError);
        }
        throw retryError;
      }
    }
  }

  private async attemptToolCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    await this.ensureSession();
    const response = await this.post({
      jsonrpc: "2.0",
      id: this.nextRequestId++,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const payload = parseRpcBody(response.text);
    if (payload?.error) throw new ObsearchToolError(payload.error.message);
    const content = payload?.result?.content ?? [];
    const text = content
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("\n");
    if (payload?.result?.isError) {
      throw new ObsearchToolError(text || `obsearch tool '${name}' failed`);
    }
    return text;
  }

  /** Establish and cache a session id, running the `initialize` handshake once. */
  private async ensureSession(): Promise<void> {
    if (this.sessionId) return;

    this.log("debug", "handshake started");
    const init = await this.post({
      jsonrpc: "2.0",
      id: this.nextRequestId++,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
      },
    });
    // The body is already in hand, and this is the only reply that carries
    // `serverInfo` — reading it here costs no extra round trip.
    this.serverVersion = parseRpcBody(init.text)?.result?.serverInfo?.version ?? null;
    this.log("info", `server version: ${this.serverVersion ?? "not reported"}`);

    const sessionId = headerValue(init.headers, "mcp-session-id");
    if (!sessionId) {
      throw new ObsearchUnreachable(this.endpoint, new Error("no mcp-session-id in response"));
    }
    this.sessionId = sessionId;

    // No id, so the server has nothing to reply with: 202 Accepted is success.
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    // The session id itself stays out of the log: it is a credential for as
    // long as the session lives.
    this.log("info", "session established");
  }

  private async post(
    body: { jsonrpc: "2.0"; method: string; id?: number; params?: unknown },
  ): Promise<{ text: string; headers: Record<string, string> }> {
    // Refuse here rather than in the constructor: `onload` builds a client from
    // whatever is saved, and throwing there would take the whole plugin down
    // instead of showing one actionable message in the search modal.
    if (this.rejected) {
      this.log("warn", `refused ${body.method}: invalid endpoint (${this.rejected})`);
      throw new ObsearchEndpointInvalid(this.rejected);
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      // FastMCP negotiates on this and answers with SSE by default.
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    if (this.token) headers.Authorization = `Bearer ${this.token}`;

    let response;
    try {
      response = await requestUrl({
        url: this.endpoint,
        method: "POST",
        headers,
        body: JSON.stringify(body),
        // Inspect non-2xx ourselves: 404 means "session gone", which is recoverable.
        throw: false,
      });
    } catch (error) {
      // requestUrl still throws on DNS/connection failure — the server is down.
      this.log("warn", `${body.method}: connection failed (${String(error)})`);
      throw new SessionStale(String(error));
    }

    if (response.status < 200 || response.status >= 300) {
      this.log("warn", `${body.method}: HTTP ${response.status}`);
    }

    // Before the retryable statuses, and never retried itself: a fresh session
    // presents the same token and is refused the same way.
    if (response.status === 401 || response.status === 403) {
      throw new ObsearchUnauthorized(this.endpoint);
    }
    if (response.status === 404 || response.status === 400) {
      // Without a session there is nothing to have gone stale: whatever is
      // listening does not speak MCP at this path. Retrying cannot help.
      if (body.method === "initialize") {
        throw new ObsearchEndpointOccupied(this.endpoint, response.status);
      }
      throw new SessionStale();
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ObsearchUnreachable(
        this.endpoint,
        new Error(`HTTP ${response.status}: ${response.text?.slice(0, 200) ?? ""}`),
      );
    }
    return { text: response.text ?? "", headers: response.headers ?? {} };
  }
}

/** UTF-8 size of a reply, which is what "how much came back" means on the wire. */
function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * An error as it may be logged.
 *
 * A tool error's message is the server's own text, which can quote the note
 * path or query it was asked about — so only its length is kept. Transport
 * errors name the endpoint and the status, which is what a report needs.
 */
function describeError(error: unknown): string {
  if (error instanceof ObsearchToolError) {
    return `ObsearchToolError <${error.message.length} chars>`;
  }
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? ` (cause: ${error.cause.message})` : "";
    return `${error.name}: ${error.message}${cause}`;
  }
  return String(error);
}

/** The reason this endpoint is unusable, or null when it is fine to send to. */
function endpointProblem(endpoint: string): string | null {
  const check = validateEndpoint(endpoint);
  if (check.valid) return null;
  return check.reason ?? `"${endpoint}" is not a usable obsearch endpoint.`;
}

/** Obsidian normalises header casing inconsistently across versions; look it up either way. */
function headerValue(headers: Record<string, string>, name: string): string | null {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return null;
}

/**
 * Read a JSON-RPC payload from either transport shape FastMCP may use: a plain
 * JSON body, or `event: message\ndata: {…}` SSE frames. The last `data:` frame
 * wins, since that is the response to our request.
 */
export function parseRpcBody(body: string): JsonRpcResponse | null {
  const text = body.trim();
  if (!text) return null;
  if (text.startsWith("{")) {
    try {
      return JSON.parse(text) as JsonRpcResponse;
    } catch {
      return null;
    }
  }
  let latest: JsonRpcResponse | null = null;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      latest = JSON.parse(line.slice("data:".length).trim()) as JsonRpcResponse;
    } catch {
      // A frame we can't read is not fatal; keep whatever we already have.
    }
  }
  return latest;
}
