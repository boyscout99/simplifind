/**
 * Right-sidebar pane showing the active note's graph connections.
 *
 * `note_links` is a pure graph lookup with no embedding call, so it is far
 * cheaper than search — but rapid tab switching would still spam the server, so
 * lookups are debounced and cached per path.
 */

import { ItemView, TFile, WorkspaceLeaf } from "obsidian";

import { ObsearchClient, ObsearchUnauthorized, ObsearchUnreachable } from "./mcp-client";
import { parseNoteLinks, type NoteLinks } from "./parse";
import type { VaultGuard } from "./vault-identity";

export const RELATED_VIEW_TYPE = "obsearch-related";

/** Shorter than the search debounce: no embedding call, so the cost of being eager is low. */
const DEBOUNCE_MS = 200;

export class RelatedView extends ItemView {
  private cache = new Map<string, NoteLinks>();
  private timer: number | null = null;
  /** The path whose result we are currently willing to render; a reply for any other path is stale. */
  private pendingPath: string | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private client: ObsearchClient,
    private guard: VaultGuard,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return RELATED_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Related notes";
  }

  getIcon(): string {
    return "links-coming-in";
  }

  async onOpen(): Promise<void> {
    this.contentEl.addClass("obsearch-related");

    this.registerEvent(this.app.workspace.on("file-open", () => this.scheduleRefresh()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.scheduleRefresh()));
    // An edited note may gain or lose links, so its cached answer is no longer true.
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        this.cache.delete(file.path);
        if (file.path === this.app.workspace.getActiveFile()?.path) this.scheduleRefresh();
      }),
    );

    this.scheduleRefresh();
  }

  async onClose(): Promise<void> {
    if (this.timer !== null) window.clearTimeout(this.timer);
  }

  private scheduleRefresh() {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.refresh(), DEBOUNCE_MS);
  }

  private async refresh() {
    const file = this.app.workspace.getActiveFile();
    if (!(file instanceof TFile) || file.extension !== "md") {
      this.pendingPath = null;
      this.renderMessage("Open a note to see its connections.");
      return;
    }

    this.pendingPath = file.path;

    const cached = this.cache.get(file.path);
    if (cached) {
      this.renderLinks(cached);
      return;
    }

    this.renderMessage("Loading…");
    try {
      const links = parseNoteLinks(await this.client.noteLinks(file.path));
      const wrongVault = await this.guard.check();
      if (this.pendingPath !== file.path) return; // moved on to another note
      this.cache.set(file.path, links);
      this.renderLinks(links, wrongVault);
    } catch (error) {
      if (this.pendingPath !== file.path) return;
      // Inline, never a Notice: this fires on every tab switch while the server
      // is down, and a toast per switch would be unusable.
      this.renderMessage(
        error instanceof ObsearchUnreachable || error instanceof ObsearchUnauthorized
          ? error.message
          : `obsearch: ${(error as Error).message}`,
      );
    }
  }

  private renderMessage(text: string) {
    this.contentEl.empty();
    this.contentEl.createDiv({ cls: "obsearch-related-message", text });
  }

  private renderLinks(links: NoteLinks, wrongVault: string | null = null) {
    const el = this.contentEl;
    el.empty();

    // A pane full of note names from another vault reads as "this note has no
    // connections yet" unless it says otherwise.
    if (wrongVault) {
      el.createDiv({ cls: "obsearch-related-message", text: wrongVault });
    }

    el.createDiv({ cls: "obsearch-related-path", text: links.path });

    if (links.tags.length) {
      const tags = el.createDiv({ cls: "obsearch-related-tags" });
      for (const tag of links.tags) {
        tags.createSpan({ cls: "obsearch-related-tag", text: `#${tag}` });
      }
    }

    this.renderSection(el, "Backlinks", links.backlinks);
    this.renderSection(el, "Outgoing links", links.outlinks);
    this.renderSection(el, "Connected", links.connected);
  }

  private renderSection(parent: HTMLElement, label: string, paths: string[]) {
    const section = parent.createDiv({ cls: "obsearch-related-section" });
    section.createDiv({
      cls: "obsearch-related-heading",
      text: `${label} (${paths.length})`,
    });
    if (!paths.length) {
      section.createDiv({ cls: "obsearch-related-empty", text: "none" });
      return;
    }
    for (const path of paths) {
      const item = section.createDiv({ cls: "obsearch-related-item" });
      const link = item.createEl("a", { cls: "obsearch-related-link", text: displayName(path) });
      link.setAttr("aria-label", path);
      link.addEventListener("click", (evt) => {
        evt.preventDefault();
        void this.app.workspace.openLinkText(path, "", evt.metaKey || evt.ctrlKey);
      });
    }
  }
}

function displayName(path: string): string {
  const name = path.split("/").pop() ?? path;
  return name.endsWith(".md") ? name.slice(0, -3) : name;
}
