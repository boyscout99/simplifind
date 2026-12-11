/**
 * Opening a hit at the passage it was about.
 *
 * obsearch returns the excerpt text but not a line number, so the line is
 * recovered by locating the excerpt in the note. This is best-effort by design:
 * when nothing matches we open the note at the top and say nothing, because a
 * hit that opens one screen too high is a far smaller problem than an error
 * message on every result.
 */

import { App, Notice, TFile } from "obsidian";

import type { Hit } from "./parse";

/** Word counts tried as anchors, longest first: specific enough to be unique, short enough to survive truncation. */
const PREFIX_LENGTHS = [8, 6, 4];

/** Collapse runs of whitespace so an excerpt that lost its wrapping still matches the source. */
function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Open the note behind a hit, scrolled to the matched passage when it can be found.
 *
 * @param newTab Open in a new tab (Cmd/Ctrl+Enter) rather than the current one.
 */
export async function openHit(app: App, hit: Hit, newTab: boolean): Promise<void> {
  const file = app.vault.getAbstractFileByPath(hit.path);
  if (!(file instanceof TFile)) {
    new Notice(`Simplifind: no note at ${hit.path}`);
    return;
  }

  const line = await findPassageLine(app, file, hit.excerpt);
  const leaf = app.workspace.getLeaf(newTab);
  await leaf.openFile(file, line === null ? undefined : { eState: { line } });
}

/**
 * Find the 0-based line where a hit's excerpt starts, or null when it can't be located.
 *
 * Exported for the sake of being testable in isolation from the workspace.
 */
export async function findPassageLine(
  app: App,
  file: TFile,
  excerpt: string,
): Promise<number | null> {
  const firstLine = excerpt.split("\n").find((l) => l.trim().length > 0);
  if (!firstLine) return null;

  // Verbose excerpts mark truncation with an ellipsis at either end; the
  // fragment next to it is a partial word and cannot be matched.
  const anchor = normalise(firstLine.replace(/^…\s*\S*/, "").replace(/\S*\s*…$/, ""));
  if (!anchor) return null;

  const content = await app.vault.cachedRead(file);
  const lines = content.split("\n");
  const normalisedLines = lines.map(normalise);
  const words = anchor.split(" ");

  for (const length of PREFIX_LENGTHS) {
    if (words.length < length) continue;
    const prefix = words.slice(0, length).join(" ");
    const index = normalisedLines.findIndex((l) => l.includes(prefix));
    if (index !== -1) return index;
  }
  // Short anchors (a heading, say) have fewer words than the shortest prefix.
  const index = normalisedLines.findIndex((l) => l.length > 0 && l.includes(anchor));
  return index === -1 ? null : index;
}
