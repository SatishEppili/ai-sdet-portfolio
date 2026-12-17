/**
 * Models write typographic characters: "2‑year" with a non-breaking hyphen (U+2011), narrow
 * no-break spaces, curly apostrophes ("don’t"). Matching model output against plain-ASCII
 * patterns without normalising caused false results twice in this repo (rag-eval scored correct
 * answers wrong; ai-redteam counted a refusal as a successful attack). Normalise first.
 */
export const normaliseText = (s: string) =>
  s
    .replace(/[‐-―−]/g, '-')
    .replace(/[   ]/g, ' ')
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”‟″]/g, '"');

/** Reject oversized user input before it reaches a paid model (OWASP LLM10). */
export const MAX_INPUT_CHARS = Number(process.env.MAX_INPUT_CHARS ?? 4000);
