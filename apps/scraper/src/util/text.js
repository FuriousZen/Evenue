"use strict";

/**
 * Small text helpers shared by the source adapters.
 *
 * WordPress in particular returns HTML-entity-encoded titles
 * (`Arts &amp;#038; Sciences`), and several feeds put HTML in the description.
 * Both must be cleaned before the text ever reaches the deduplicator,
 * otherwise `&amp;` vs `&` becomes a spurious difference.
 */

/** Named entities that actually show up in campus listings. */
const NAMED_ENTITIES = Object.freeze({
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  times: "×",
  amp_: "&",
});

/**
 * Decode HTML entities: named, decimal (`&#038;`) and hex (`&#x26;`).
 *
 * Applied repeatedly (bounded) because WordPress double-encodes often enough
 * to matter: `&amp;#038;` needs two passes to become `&`.
 *
 * @param {unknown} input
 * @param {number} [maxPasses=3]
 * @returns {string}
 */
function decodeEntities(input, maxPasses = 3) {
  let s = input === null || input === undefined ? "" : String(input);
  for (let pass = 0; pass < maxPasses; pass++) {
    const before = s;
    s = s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body) => {
      if (body[0] === "#") {
        const isHex = body[1] === "x" || body[1] === "X";
        const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      const named = NAMED_ENTITIES[body.toLowerCase()];
      return named === undefined ? match : named;
    });
    if (s === before) break;
  }
  return s;
}

/**
 * Strip HTML tags and collapse the resulting whitespace.
 *
 * Deliberately regex-based rather than a full parser: the input is a short
 * description field, not a document, and pulling in a DOM implementation for
 * this would be disproportionate. Block-level tags become spaces so that
 * `<p>a</p><p>b</p>` does not turn into `ab`.
 *
 * @param {unknown} input
 * @returns {string}
 */
function stripHtml(input) {
  if (input === null || input === undefined) return "";
  return decodeEntities(
    String(input)
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, " ")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * First argument that is a non-empty string after trimming.
 * @param {...unknown} values
 * @returns {string}
 */
function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

/**
 * Truncate to a maximum length on a word boundary where possible.
 * @param {string} input
 * @param {number} maxLength
 * @returns {string}
 */
function truncate(input, maxLength) {
  const s = String(input ?? "");
  if (s.length <= maxLength) return s;
  const cut = s.slice(0, maxLength);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > maxLength * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd();
}

module.exports = { NAMED_ENTITIES, decodeEntities, stripHtml, firstNonEmpty, truncate };
