"use strict";

/**
 * Deterministic synthetic corpus generator.
 *
 * Produces a stream of campus event LISTINGS in which the ground truth is
 * known by construction: every listing carries a `truthGroup`, and two
 * listings share a group iff they describe the same real event.
 *
 * That is what makes an end-to-end dedup measurement possible. The pairwise
 * fixture set in test/fixtures/duplicate-pairs.json measures the SCORER; this
 * measures the whole pipeline, blocking included, because a duplicate the
 * blocking stage never surfaces as a candidate is just as lost as one the
 * scorer rejects.
 *
 * Everything is driven by a seeded PRNG, so the same seed always yields the
 * same corpus and a run can be repeated exactly.
 *
 * IMPORTANT CAVEAT, stated here because it belongs next to the code: the
 * perturbations below are drawn from the same families of variation the
 * normalizer was designed to handle. This corpus is therefore a
 * self-consistency check at scale, NOT an independent benchmark. Seeding
 * from a live scraper harvest is the real-data counterpart; this is the
 * version that needs no network.
 */

/**
 * mulberry32: a small, fast, well-distributed seeded PRNG.
 * @param {number} seed
 * @returns {() => number} values in [0, 1)
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const EVENT_KINDS = [
  "Career Fair", "Job Fair", "Internship Fair", "Info Session", "Information Session",
  "Workshop", "Seminar", "Colloquium", "Symposium", "Panel", "Open House",
  "Networking Night", "General Body Meeting", "Speaker Series", "Bootcamp",
  "Hackathon", "Career Chat", "Resume Review", "Mock Interview Session",
  "Research Showcase", "Alumni Mixer", "Industry Night", "Tech Talk",
];

const SUBJECTS = [
  "Computer Science", "Electrical and Computer Engineering", "Data Science",
  "Biomedical Engineering", "Mechanical Engineering", "Chemistry", "Physics",
  "Statistics", "Economics", "Psychology", "Public Policy", "Nursing",
  "Commerce", "Architecture", "Environmental Science", "Mathematics",
  "Global Studies", "Neuroscience", "Materials Science", "Systems Engineering",
];

const CLUBS = [
  "Robotics Club", "Chess Club", "Debate Society", "Photography Club",
  "Society of Women Engineers", "National Society of Black Engineers",
  "Association for Computing Machinery", "Blockchain Club", "Consulting Club",
  "Investment Group", "Outdoors Club", "Model United Nations",
  "Entrepreneurship Society", "Data Science Club", "Astronomy Club",
];

const VENUES = [
  "Newcomb Hall Ballroom", "Rice Hall 130", "Thornton Hall E316",
  "Clemons Library 322", "Bryant Hall", "Alumni Hall", "Old Cabell Hall",
  "John Paul Jones Arena", "Rouss Hall 403", "Garrett Hall",
  "Wilson Hall Auditorium", "Chemistry Building 402", "Monroe Hall 130",
  "Minor Hall 125", "Halsey Hall 123", "Pinn Hall Conference Center",
  "Darden School Classroom 50", "The Lawn", "Student Activities Building",
  "Culbreth Theatre",
];

const ORGS = [
  "Career Center", "Office of Undergraduate Research", "Graduate School",
  "Student Activities Center", "Alumni Association", "School of Engineering",
  "College of Arts and Sciences", "Office of Sustainability",
  "International Studies Office", "Student Council",
];

const QUALIFIERS = ["Fall", "Spring", "Annual", "Virtual", "Hybrid", "Undergraduate", "Graduate", ""];

const SOURCE_NAMES = [
  "Campus Calendar", "Career Center Feed", "Student Orgs Portal",
  "Engineering Events", "Alumni Calendar", "Department Newsletter",
  "University Master Calendar",
];

const CAREER_KINDS = new Set([
  "Career Fair", "Job Fair", "Internship Fair", "Networking Night",
  "Career Chat", "Resume Review", "Mock Interview Session", "Alumni Mixer",
  "Industry Night",
]);

const FAIR_KINDS = new Set(["Career Fair", "Job Fair", "Internship Fair"]);

const ACADEMIC_KINDS = new Set([
  "Seminar", "Colloquium", "Symposium", "Speaker Series", "Research Showcase",
  "Tech Talk",
]);

/**
 * The registry-style tags a scraped listing of this kind would carry.
 *
 * The scraper stamps each event with its source's registry tags (`campus`,
 * `career`, `job-fair`, `student-org`, `academic`), so a synthetic corpus
 * has to carry the same vocabulary or a `?tag=job-fair` filter against it
 * would match nothing.
 *
 * @param {string} kind an EVENT_KINDS entry
 * @param {boolean} clubHosted whether the topic is a student club
 * @returns {string[]}
 */
function registryTags(kind, clubHosted) {
  const tags = ["campus"];
  if (CAREER_KINDS.has(kind)) tags.push("career");
  if (FAIR_KINDS.has(kind)) tags.push("job-fair");
  if (clubHosted) tags.push("student-org");
  if (ACADEMIC_KINDS.has(kind)) tags.push("academic");
  return tags;
}

// --- Perturbation operators -------------------------------------------------
// Each takes (text, rng) and returns a variant. They model how DIFFERENT
// SOURCES render the SAME event, not random noise.

const ABBREVIATE = new Map([
  ["Computer Science", "CS"],
  ["Electrical and Computer Engineering", "ECE"],
  ["Biomedical Engineering", "BME"],
  ["General Body Meeting", "GBM"],
  ["Information Session", "Info Session"],
  ["Society of Women Engineers", "SWE"],
  ["National Society of Black Engineers", "NSBE"],
  ["Association for Computing Machinery", "ACM"],
  ["International Studies Office", "ISO"],
  ["Department", "Dept"],
  ["Building", "Bldg"],
  ["Auditorium", "Aud."],
  ["Ballroom", "Ballrm"],
  ["Room", "Rm"],
  ["and", "&"],
]);

/** @param {string} text @param {() => number} rng */
function opAbbreviate(text, rng) {
  const applicable = [...ABBREVIATE].filter(([long]) => text.includes(long));
  if (applicable.length === 0) return text;
  const [long, short] = applicable[Math.floor(rng() * applicable.length)];
  return text.replace(long, short);
}

function opCase(text, rng) {
  const roll = rng();
  if (roll < 0.34) return text.toUpperCase();
  if (roll < 0.67) return text.toLowerCase();
  return text;
}

function opWhitespace(text, rng) {
  return rng() < 0.5 ? `  ${text.replace(/ /g, "  ")} ` : ` ${text}`;
}

function opPunctuation(text, rng) {
  const roll = rng();
  if (roll < 0.25) return text.replace(/ - /g, ": ");
  if (roll < 0.5) return text.replace(/:/g, " -");
  if (roll < 0.75) return text.replace(/'/g, "’");
  return text.replace(/ and /g, " & ");
}

function opSuffix(text, rng) {
  const suffixes = [
    " | Register Now", " (Free Pizza)", " - All Majors Welcome",
    " [RSVP Required]", " - Hosted by the Career Center", " 2026",
  ];
  return text + suffixes[Math.floor(rng() * suffixes.length)];
}

function opTypo(text, rng) {
  const words = text.split(" ").filter((w) => w.length > 5);
  if (words.length === 0) return text;
  const word = words[Math.floor(rng() * words.length)];
  const at = 1 + Math.floor(rng() * (word.length - 2));
  const typo = word.slice(0, at) + word.slice(at + 1); // drop one character
  return text.replace(word, typo);
}

function opPlural(text, rng) {
  const words = text.split(" ");
  const index = words.findIndex((w) => w.length > 4 && !w.endsWith("s"));
  if (index === -1) return text;
  words[index] = `${words[index]}s`;
  return words.join(" ");
}

function opAccent(text) {
  return text
    .replace(/Resume/g, "Résumé")
    .replace(/Cafe/g, "Café");
}

const TITLE_OPS = [
  opAbbreviate, opCase, opWhitespace, opPunctuation, opSuffix, opTypo, opPlural,
  (t) => opAccent(t),
];

const VENUE_OPS = [
  opAbbreviate,
  opCase,
  opWhitespace,
  (text, rng) =>
    rng() < 0.5 ? `${text}, 3rd Floor` : `${text}, 1405 University Ave`,
  (text) => text.split(",")[0],
];

/**
 * Generate a corpus of listings with known ground truth.
 *
 * @param {{seed?: number, distinctEvents?: number, startDate?: Date,
 *          spanDays?: number, maxListingsPerEvent?: number}} [options]
 * @returns {{listings: object[], stats: {distinctEvents: number,
 *            listings: number, duplicateListings: number}}}
 */
function generateCorpus(options = {}) {
  const {
    seed = 20260808,
    distinctEvents = 4000,
    startDate = new Date("2026-09-01T00:00:00Z"),
    spanDays = 120,
    maxListingsPerEvent = 4,
  } = options;

  const rng = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  const listings = [];
  let duplicateListings = 0;

  for (let group = 0; group < distinctEvents; group++) {
    const kind = pick(EVENT_KINDS);
    const clubHosted = rng() >= 0.5;
    const topic = clubHosted ? pick(CLUBS) : pick(SUBJECTS);
    const qualifier = pick(QUALIFIERS);
    const baseTitle = [qualifier, topic, kind].filter(Boolean).join(" ");

    const venue = pick(VENUES);
    const org = rng() < 0.6 ? pick(ORGS) : topic;

    // Start times land on realistic half-hour boundaries during the day.
    const dayOffset = Math.floor(rng() * spanDays);
    const hour = 9 + Math.floor(rng() * 11);
    const minute = rng() < 0.5 ? 0 : 30;
    const start = new Date(startDate.getTime() + dayOffset * 86_400_000);
    start.setUTCHours(hour, minute, 0, 0);

    // How many sources list this event? Most events appear once; a
    // meaningful minority are cross-posted, which is where duplicates come
    // from in the real corpus too.
    const roll = rng();
    const copies =
      roll < 0.55 ? 1 : roll < 0.8 ? 2 : roll < 0.94 ? 3 : maxListingsPerEvent;

    for (let copy = 0; copy < copies; copy++) {
      let title = baseTitle;
      let location = venue;
      let startTime = new Date(start);

      if (copy > 0) {
        duplicateListings++;

        // Apply one or two title perturbations.
        const opCount = rng() < 0.6 ? 1 : 2;
        for (let i = 0; i < opCount; i++) {
          title = TITLE_OPS[Math.floor(rng() * TITLE_OPS.length)](title, rng);
        }
        if (rng() < 0.6) {
          location = VENUE_OPS[Math.floor(rng() * VENUE_OPS.length)](location, rng);
        }
        // Time drift: rounding, "doors open", or timezone sloppiness.
        const driftMinutes = Math.floor(rng() * 16) - 5;
        startTime = new Date(start.getTime() + driftMinutes * 60_000);
      }

      listings.push({
        truthGroup: `g${group}`,
        title,
        description: `${topic} ${kind.toLowerCase()} hosted by ${org}.`,
        startTime: startTime.toISOString(),
        endTime: new Date(startTime.getTime() + 90 * 60_000).toISOString(),
        location,
        org: copy > 0 && rng() < 0.3 ? opAbbreviate(org, rng) : org,
        tags: [...registryTags(kind, clubHosted), kind.toLowerCase().replace(/ /g, "-")],
        sourceName: pick(SOURCE_NAMES),
        sourceId: `synthetic-${Math.floor(rng() * 12)}`,
        sourceUrl: `https://synthetic.edu/events/g${group}/c${copy}`,
      });
    }
  }

  // Shuffle so that duplicates do not arrive back to back; arrival order
  // must not be what makes the pipeline work.
  for (let i = listings.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [listings[i], listings[j]] = [listings[j], listings[i]];
  }

  return {
    listings,
    stats: {
      distinctEvents,
      listings: listings.length,
      duplicateListings,
    },
  };
}

/**
 * Pairwise clustering evaluation.
 *
 * Compares the partition the pipeline produced (listings grouped by the
 * canonical document they landed in) against the true partition (listings
 * grouped by `truthGroup`), over all pairs.
 *
 * This is the standard entity-resolution metric and it is much harsher than
 * pairwise scoring accuracy, because a single missed merge in a 4-listing
 * group costs several pairs.
 *
 * @param {{truthGroup: string, clusterId: string}[]} assignments
 * @returns {{tp: number, fp: number, fn: number, precision: number,
 *            recall: number, f1: number, truePairs: number, predictedPairs: number}}
 */
function evaluateClustering(assignments) {
  const byTruth = new Map();
  const byCluster = new Map();
  const byBoth = new Map();

  for (const { truthGroup, clusterId } of assignments) {
    byTruth.set(truthGroup, (byTruth.get(truthGroup) ?? 0) + 1);
    byCluster.set(clusterId, (byCluster.get(clusterId) ?? 0) + 1);
    const key = `${truthGroup} ${clusterId}`;
    byBoth.set(key, (byBoth.get(key) ?? 0) + 1);
  }

  const pairs = (n) => (n * (n - 1)) / 2;
  const truePairs = [...byTruth.values()].reduce((s, n) => s + pairs(n), 0);
  const predictedPairs = [...byCluster.values()].reduce((s, n) => s + pairs(n), 0);
  const tp = [...byBoth.values()].reduce((s, n) => s + pairs(n), 0);

  const fp = predictedPairs - tp;
  const fn = truePairs - tp;
  const precision = predictedPairs === 0 ? 1 : tp / predictedPairs;
  const recall = truePairs === 0 ? 1 : tp / truePairs;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  return { tp, fp, fn, precision, recall, f1, truePairs, predictedPairs };
}

module.exports = { mulberry32, registryTags, generateCorpus, evaluateClustering };
