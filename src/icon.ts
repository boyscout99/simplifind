/**
 * The plugin's own icon.
 *
 * Obsidian ships Lucide, and `search` was standing in for obsearch everywhere —
 * indistinguishable from core search in the ribbon. `addIcon` registers an SVG
 * under a name usable anywhere an `IconName` is: ribbon, view tab, buttons.
 *
 * Constraints imposed by Obsidian: the markup must be the *contents* of an SVG
 * sized to a 100×100 viewBox, and it must draw in `currentColor` so it inherits
 * the theme's ribbon/tab colours in both light and dark mode.
 */

import { addIcon } from "obsidian";

export const OBSEARCH_ICON = "obsearch-glass";

/**
 * A lens over three linked nodes: search, plus the graph expansion that makes it obsearch.
 *
 * Same geometry as .github/assets/obsearch-favicon.svg (the heavy-stroke variant, legible at
 * ribbon size), minus its white tile. The dark ink becomes `currentColor`; the one
 * highlighted node takes the theme accent, falling back to the brand purple.
 */
const OBSEARCH_SVG = `
<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
  <circle cx="42" cy="42" r="32" stroke-width="8" />
  <path d="M66 66 L89 89" stroke-width="11" />
  <path d="M30 34 L54 29 L43 56 Z" stroke-width="5" />
</g>
<circle cx="30" cy="34" r="7" fill="currentColor" />
<circle cx="43" cy="56" r="7" fill="currentColor" />
<circle cx="54" cy="29" r="10" style="fill: var(--interactive-accent, #7c3aed)" />`;

/** Idempotent — Obsidian overwrites by id, so a plugin reload re-registers cleanly. */
export function registerObsearchIcon(): void {
  addIcon(OBSEARCH_ICON, OBSEARCH_SVG);
}
