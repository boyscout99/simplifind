/**
 * The search modal — this plugin's headline feature.
 *
 * `SuggestModal` wants suggestions synchronously, but every obsearch query
 * embeds the query text through Ollama and takes hundreds of milliseconds. So
 * `getSuggestions` only ever returns what is already cached, and a debounced
 * background search re-triggers the input once results land.
 */

import { App, SuggestModal } from "obsidian";

import { ObsearchClient, ObsearchUnauthorized, ObsearchUnreachable } from "./mcp-client";
import { openHit } from "./open-note";
import { parseSearchResults, type Hit } from "./parse";
import type { ObsearchSettings } from "./settings";
import type { VaultGuard } from "./vault-identity";

/** Long enough that typing a phrase costs one query, short enough not to feel laggy. */
const DEBOUNCE_MS = 350;

/** Below this, a query matches most of the vault and is not worth an embedding call. */
const MIN_QUERY_LENGTH = 3;

/** A result row, or a transient message rendered as a row so it can never be missed. */
type Row = { kind: "hit"; hit: Hit } | { kind: "status"; text: string; detail?: string };

export class SearchModal extends SuggestModal<Row> {
  private rows: Row[] = [];
  private timer: number | null = null;
  /** Monotonic id; a reply whose id is not the latest is a stale query and is dropped. */
  private latestRequest = 0;
  private lastQuery = "";

  constructor(
    app: App,
    private client: ObsearchClient,
    private settings: ObsearchSettings,
    private guard: VaultGuard,
  ) {
    super(app);
    this.setPlaceholder("Search your vault by meaning…");
    this.limit = 100; // obsearch already ranked and truncated; don't re-filter
    this.setInstructions([
      { command: "↵", purpose: "open" },
      { command: "⌘ ↵", purpose: "open in new tab" },
      { command: "esc", purpose: "dismiss" },
    ]);
  }

  getSuggestions(query: string): Row[] {
    const trimmed = query.trim();
    if (trimmed !== this.lastQuery) {
      this.lastQuery = trimmed;
      this.scheduleSearch(trimmed);
    }
    return this.rows;
  }

  /** Debounce per query so holding a key down costs one request, not one per keystroke. */
  private scheduleSearch(query: string) {
    if (this.timer !== null) window.clearTimeout(this.timer);

    if (query.length < MIN_QUERY_LENGTH) {
      this.latestRequest += 1; // invalidate anything in flight
      this.setRows(query ? [{ kind: "status", text: `Type at least ${MIN_QUERY_LENGTH} characters` }] : []);
      return;
    }

    this.setRows([{ kind: "status", text: "Searching…" }]);
    this.timer = window.setTimeout(() => void this.runSearch(query), DEBOUNCE_MS);
  }

  private async runSearch(query: string) {
    const requestId = ++this.latestRequest;
    try {
      const text = await this.client.searchVault(query, this.settings.resultCount);
      // Cached after the first search, so this costs one call per endpoint.
      const wrongVault = await this.guard.check();
      if (requestId !== this.latestRequest) return; // a newer query has since been sent
      const hits = parseSearchResults(text);
      const rows: Row[] = hits.length
        ? hits.map((hit) => ({ kind: "hit" as const, hit }))
        : [{ kind: "status", text: "No results" }];
      // Above the results, not instead of them: the name is user-settable, so
      // this is advice rather than a verdict — and hits from the wrong vault
      // otherwise look completely normal until one is opened.
      if (wrongVault) {
        rows.unshift({
          kind: "status",
          text: wrongVault,
          detail: "Settings → Simplifind → MCP endpoint",
        });
      }
      this.setRows(rows);
    } catch (error) {
      if (requestId !== this.latestRequest) return;
      this.setRows([
        error instanceof ObsearchUnreachable
          ? { kind: "status", text: error.message, detail: "obsearch serve --transport http --profile full" }
          : error instanceof ObsearchUnauthorized
            ? { kind: "status", text: error.message, detail: "Settings → Simplifind → Access token" }
            : { kind: "status", text: `obsearch: ${(error as Error).message}` },
      ]);
    }
  }

  /** Replace the rows and make SuggestModal re-read them by re-firing the input event. */
  private setRows(rows: Row[]) {
    this.rows = rows;
    this.inputEl.dispatchEvent(new Event("input"));
  }

  renderSuggestion(row: Row, el: HTMLElement) {
    if (row.kind === "status") {
      el.addClass("obsearch-status");
      el.createDiv({ cls: "obsearch-status-text", text: row.text });
      if (row.detail) el.createEl("code", { cls: "obsearch-status-detail", text: row.detail });
      return;
    }

    const { hit } = row;
    el.addClass("obsearch-hit");

    const header = el.createDiv({ cls: "obsearch-hit-header" });
    header.createDiv({ cls: "obsearch-hit-title", text: hit.title });
    header.createDiv({ cls: "obsearch-hit-score", text: hit.score.toFixed(2) });

    const meta = el.createDiv({ cls: "obsearch-hit-meta" });
    meta.createSpan({ cls: "obsearch-hit-path", text: hit.path });
    if (hit.via) {
      meta.createSpan({ cls: "obsearch-hit-via", text: `via ${basename(hit.via)}` });
    }

    if (hit.excerpt) {
      el.createDiv({ cls: "obsearch-hit-excerpt", text: hit.excerpt });
    }
  }

  onChooseSuggestion(row: Row, evt: MouseEvent | KeyboardEvent) {
    if (row.kind !== "hit") return;
    void openHit(this.app, row.hit, evt.metaKey || evt.ctrlKey);
  }

  onClose() {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.latestRequest += 1; // drop any reply still in flight
  }
}

function basename(path: string): string {
  const name = path.split("/").pop() ?? path;
  return name.endsWith(".md") ? name.slice(0, -3) : name;
}
