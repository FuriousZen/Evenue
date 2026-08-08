"use strict";

/**
 * Text normalization for fuzzy event deduplication.
 *
 * Everything here is pure and deterministic: same input -> same output, no
 * clocks, no randomness, no locale-dependent behaviour. Unicode escapes are
 * written explicitly (\uXXXX) so the source file stays ASCII-safe.
 */

/**
 * Domain abbreviation dictionary.
 *
 * Campus listings are full of abbreviations that break pure edit-distance
 * matching: "CS Career Fair" vs "Computer Science Career Fair" has a
 * Levenshtein ratio around 0.55 but is obviously the same event. Expanding
 * both sides to a canonical long form before comparison beats lowering the
 * similarity threshold, because a low threshold destroys precision across the
 * whole corpus while expansion only affects the strings that contain the
 * abbreviation.
 *
 * Entries are deliberately conservative. Short, highly ambiguous tokens
 * ("me", "ai", "ds", "u", "n"/"s"/"e"/"w") are NOT expanded: on a labelled
 * fixture set they cost more precision than they buy in recall.
 *
 * Keys MUST already be base-normalized (lowercase, punctuation stripped,
 * single space separated).
 */
const ABBREVIATIONS = new Map(Object.entries({
  // --- Institutions -------------------------------------------------------
  uva: "university of virginia",
  vcu: "virginia commonwealth university",
  gmu: "george mason university",
  jmu: "james madison university",
  vpi: "virginia tech",
  mit: "massachusetts institute of technology",
  nyu: "new york university",
  ucla: "university of california los angeles",
  unc: "university of north carolina",
  univ: "university",
  coll: "college",

  // --- Academic units -----------------------------------------------------
  cs: "computer science",
  cse: "computer science and engineering",
  ece: "electrical and computer engineering",
  engr: "engineering",
  seas: "school of engineering and applied science",
  mgmt: "management",
  math: "mathematics",
  maths: "mathematics",
  chem: "chemistry",
  psych: "psychology",
  econ: "economics",
  stats: "statistics",
  bme: "biomedical engineering",

  // --- Org / event vocabulary --------------------------------------------
  dept: "department",
  depts: "departments",
  assoc: "association",
  assn: "association",
  cmte: "committee",
  intl: "international",
  natl: "national",
  info: "information",
  infosession: "information session",
  careerfair: "career fair",
  jobfair: "job fair",
  symp: "symposium",
  conf: "conference",
  expo: "exposition",
  wkshp: "workshop",
  mtg: "meeting",
  pres: "presentation",
  grad: "graduate",
  undergrad: "undergraduate",
  ugrad: "undergraduate",
  alum: "alumni",
  alumnus: "alumni",
  alumnae: "alumni",
  gbm: "general body meeting",
  hr: "human resources",

  // --- Venue vocabulary ---------------------------------------------------
  bldg: "building",
  rm: "room",
  ctr: "center",
  cntr: "center",
  centre: "center",
  aud: "auditorium",
  audit: "auditorium",
  ballrm: "ballroom",
  amphitheatre: "amphitheater",
  theatre: "theater",
  lib: "library",
  gym: "gymnasium",
  ste: "suite",
  ave: "avenue",
  blvd: "boulevard",
  hwy: "highway",
}));

/**
 * Removed for token-set comparisons: no discriminating signal, and their
 * presence/absence between two renderings of the same event is pure noise.
 */
const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "for", "to", "in", "on", "at", "by",
  "with", "from", "into", "onto", "via", "vs", "is", "are", "be", "this",
  "that", "our", "your", "its",
]);

/**
 * Listing boilerplate. Kept deliberately small: aggressive stripping costs
 * precision because two genuinely different events start to look alike once
 * you delete enough of their words.
 */
const BOILERPLATE = new Set([
  "event", "events", "presents", "presented", "hosted", "hosting", "join",
  "us", "rsvp", "register", "registration", "cancelled", "canceled",
  "postponed",
]);

/** Combining diacritical marks block. */
const COMBINING_MARKS = /[̀-ͯ]/g;

/** Strip diacritics via NFKD decomposition then drop combining marks. */
function stripDiacritics(s) {
  return s.normalize("NFKD").replace(COMBINING_MARKS, "");
}

/**
 * Base normalization: casefold, de-accent, unify typographic punctuation,
 * collapse punctuation to spaces, squeeze whitespace.
 *
 * @param {unknown} input
 * @returns {string}
 */
function normalizeText(input) {
  if (input === null || input === undefined) return "";
  let s = String(input);

  s = stripDiacritics(s);
  s = s.toLowerCase();

  // Typographic -> ASCII, before punctuation stripping, so a curly apostrophe
  // and a straight one converge.
  s = s
    .replace(/[‘’ʼ′]/g, "'")
    .replace(/[“”″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/[  -​  　]/g, " ")
    .replace(/…/g, " ");

  // Dotted acronyms: drop a period that sits BETWEEN two letters with no
  // space, so "Ph.D." -> "phd", "i.Lab" -> "ilab", "U.Va." -> "uva". The
  // no-space condition is what keeps "Dr. Smith" as two tokens (matching how
  // a source that writes "Dr Smith" would normalize), while still collapsing
  // the genuinely-acronymic forms that otherwise shatter into single letters.
  s = s.replace(/([a-z])\.(?=[a-z])/g, "$1");

  // "&" is overwhelmingly "and" in event titles.
  s = s.replace(/&/g, " and ");
  // "w/" -> "with"; must run while the slash still exists.
  s = s.replace(/\bw\//g, " with ");

  // Possessives before generic punctuation stripping, else we are left with a
  // dangling "s" token.
  s = s.replace(/'s\b/g, "");
  s = s.replace(/['"]/g, "");

  // Anything not a letter or digit becomes a space.
  s = s.replace(/[^a-z0-9]+/g, " ");
  s = s.replace(/\s+/g, " ").trim();

  // Re-join bound prefixes that hyphen-stripping just split off.
  //
  // "Non-Technical Roles" and "Non Technical Roles" and "NonTechnical Roles"
  // must all converge, and -- more importantly -- "non" must stay attached to
  // the word it negates. Left as a free-floating token it looks like a benign
  // one-sided extra word, so "Interview Skills for Technical Roles" and
  // "... for Non-Technical Roles" score as near-identical. Bound to its stem
  // it becomes a contradicting token, which is what it actually is.
  s = s.replace(BOUND_PREFIX_RE, "$1$2");

  return s;
}

/**
 * Prefixes that bind to the following word. Restricted to forms that are
 * unambiguous as standalone tokens in campus listings -- notably NOT "un"
 * (which collides with "UN Model Conference") or "no".
 */
const BOUND_PREFIXES = ["non", "anti", "pre", "post", "co", "semi", "multi"];
const BOUND_PREFIX_RE = new RegExp(
  `\\b(${BOUND_PREFIXES.join("|")}) ([a-z]{3,})`,
  "g"
);

/** Multi-word abbreviation keys, longest first so specific phrases win. */
const MULTIWORD_ABBREV = [...ABBREVIATIONS.keys()]
  .filter((k) => k.includes(" "))
  .sort((a, b) => b.length - a.length);

/**
 * Expand abbreviations in an already base-normalized string.
 * @param {string} normalized
 * @returns {string}
 */
function expandAbbreviations(normalized) {
  if (!normalized) return "";
  let s = normalized;

  for (const phrase of MULTIWORD_ABBREV) {
    // Safe word boundaries: input is single-spaced alphanumeric tokens.
    const re = new RegExp(`(^| )${phrase}( |$)`, "g");
    s = s.replace(re, `$1${ABBREVIATIONS.get(phrase)}$2`);
  }

  return s
    .split(" ")
    .map((t) => ABBREVIATIONS.get(t) ?? t)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Full canonicalization used for similarity scoring.
 * @param {unknown} input
 * @returns {string}
 */
function canonicalize(input) {
  return expandAbbreviations(normalizeText(input));
}

/**
 * Content tokens: canonicalized, stopwords/boilerplate removed, de-duplicated
 * and sorted. Sorting makes output order-independent, which is exactly what
 * token-set comparison wants.
 *
 * @param {unknown} input
 * @param {{keepStopwords?: boolean, keepBoilerplate?: boolean}} [opts]
 * @returns {string[]} sorted unique tokens
 */
function tokenize(input, opts = {}) {
  const { keepStopwords = false, keepBoilerplate = false } = opts;
  const canon = canonicalize(input);
  if (!canon) return [];

  const seen = new Set();
  const out = [];
  for (const tok of canon.split(" ")) {
    if (!tok) continue;
    if (!keepStopwords && STOPWORDS.has(tok)) continue;
    if (!keepBoilerplate && BOILERPLATE.has(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out.sort();
}

/**
 * Character n-grams over a canonicalized string. Spaces become "_" so word
 * boundaries are themselves signal, and the string is padded so short inputs
 * still yield grams and prefixes/suffixes get weighted.
 *
 * @param {string} canonical already-canonicalized text
 * @param {number} [n=3]
 * @returns {Set<string>}
 */
function ngrams(canonical, n = 3) {
  const s = String(canonical || "").replace(/ /g, "_");
  if (!s) return new Set();
  // Sentinel padding. Canonicalized text is [a-z0-9_] only (spaces
  // became underscores above), so "#" can never collide with content.
  const pad = "#".repeat(n - 1);
  const padded = pad + s + pad;
  const out = new Set();
  for (let i = 0; i + n <= padded.length; i++) {
    out.add(padded.slice(i, i + n));
  }
  return out;
}

/**
 * Very light English plural stemmer, used ONLY to decide whether two
 * otherwise-unmatched tokens are word-form variants of each other
 * ("night"/"nights", "dean"/"deans", "class"/"classes").
 *
 * Deliberately not a real stemmer (no Porter/Snowball): aggressive stemming
 * would conflate genuinely different tokens and is not needed here, because
 * edit distance already covers the rest of the variant space. Guarded on
 * length so short tokens ("is", "cs") are left alone.
 *
 * @param {string} token
 * @returns {string}
 */
function lightStem(token) {
  const t = String(token || "");
  if (t.length <= 3) return t;
  if (t.endsWith("ies") && t.length > 4) return `${t.slice(0, -3)}y`;
  if (t.endsWith("ss")) return t;
  if (t.endsWith("es") && t.length > 4) return t.slice(0, -2);
  if (t.endsWith("s")) return t.slice(0, -1);
  return t;
}

/**
 * Initials of the content tokens of a phrase, e.g.
 * "international studies office" -> "iso",
 * "society of women engineers"   -> "swe" (stopwords dropped).
 *
 * @param {string} input
 * @returns {string}
 */
function initials(input) {
  return tokenizeOrdered(input)
    .map((t) => t[0])
    .join("");
}

/**
 * Content tokens in their original order (unlike `tokenize`, which sorts).
 * Needed for initials, where order is the whole point.
 *
 * @param {unknown} input
 * @returns {string[]}
 */
function tokenizeOrdered(input) {
  const canon = canonicalize(input);
  if (!canon) return [];
  return canon
    .split(" ")
    .filter((t) => t && !STOPWORDS.has(t) && !BOILERPLATE.has(t));
}

module.exports = {
  ABBREVIATIONS,
  STOPWORDS,
  BOILERPLATE,
  stripDiacritics,
  normalizeText,
  expandAbbreviations,
  canonicalize,
  tokenize,
  tokenizeOrdered,
  ngrams,
  lightStem,
  initials,
};
