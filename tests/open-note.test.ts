import { describe, expect, it } from "vitest";

import { findPassageLine } from "../src/open-note";

const NOTE = [
  "---",
  "tags: [journal]",
  "---",
  "",
  "# Tuesday, quiet",
  "",
  "I handed the pager to Marta this morning and told her I would not be picking",
  "it up again for a while.",
  "",
  "## What the doctor said",
  "",
  "She was blunt in a way I appreciated. The body does not distinguish between a",
  "tiger and a quarterly deadline.",
].join("\n");

/** Just enough of the Obsidian App surface for `findPassageLine`. */
const app = { vault: { cachedRead: async () => NOTE } } as never;
const file = {} as never;

describe("findPassageLine", () => {
  it("finds the line an excerpt starts on", async () => {
    await expect(findPassageLine(app, file, "## What the doctor said")).resolves.toBe(9);
  });

  it("uses only the first line of a multi-line excerpt", async () => {
    const excerpt = "She was blunt in a way I appreciated. The body does\nnot distinguish";
    await expect(findPassageLine(app, file, excerpt)).resolves.toBe(11);
  });

  it("strips the ellipsis and the truncated word beside it", async () => {
    // Leading '…ded the pager' — 'ded' is half a word and must be dropped.
    await expect(findPassageLine(app, file, "…ded the pager to Marta this morning and told her I")).resolves.toBe(6);
  });

  it("falls back to a shorter prefix when the excerpt was wrapped mid-sentence", async () => {
    // The 8-word prefix spans the source's line break; the 4-word one does not.
    const excerpt = "I handed the pager to Marta this morning and told her I would not be picking it up again";
    await expect(findPassageLine(app, file, excerpt)).resolves.toBe(6);
  });

  it("matches whitespace-collapsed compact excerpts against wrapped source lines", async () => {
    await expect(findPassageLine(app, file, "tiger    and\t a quarterly")).resolves.toBe(12);
  });

  it("returns null rather than guessing when nothing matches", async () => {
    await expect(findPassageLine(app, file, "text that is nowhere in this note at all")).resolves.toBeNull();
    await expect(findPassageLine(app, file, "")).resolves.toBeNull();
    await expect(findPassageLine(app, file, "…")).resolves.toBeNull();
  });
});
