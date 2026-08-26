import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  levenshteinSimilarity,
  jaro,
  jaroWinkler,
  jaccard,
  containment,
  trigramSimilarity,
  tokenSetSimilarity,
  tokenSortSimilarity,
  tokenJaccard,
  tokenContainment,
  acronymSimilarity,
  residualAnalysis,
  tokenVariantScore,
} = require("../../src/dedupe/similarity.js");
const { tokenize } = require("../../src/dedupe/normalize.js");

describe("tokenVariantScore", () => {
  it("scores identical tokens and shared stems as 1", () => {
    expect(tokenVariantScore("workshop", "workshop")).toBe(1);
    expect(tokenVariantScore("workshop", "workshops")).toBe(1);
  });

  it("passes the edit similarity through when it clears the threshold", () => {
    const score = tokenVariantScore("entrepreneurship", "entrepeneurship");
    expect(score).toBeGreaterThanOrEqual(0.78);
    expect(score).toBeLessThan(1);
  });

  it("scores a different word as 0, not as its (low) edit similarity", () => {
    // "fall" and "spring" share a couple of characters, so their raw edit
    // similarity is small but non-zero. As a variant score that must be 0:
    // a caller taking the best score over candidates would otherwise pair
    // unrelated words when nothing better is available.
    expect(tokenVariantScore("fall", "spring")).toBe(0);
    expect(tokenVariantScore("men", "women", 0.9)).toBe(0);
  });
});

const round = (x, d = 4) => Number(x.toFixed(d));

describe("levenshteinSimilarity", () => {
  it("is 1 for identical strings, including two empties", () => {
    expect(levenshteinSimilarity("abc", "abc")).toBe(1);
    expect(levenshteinSimilarity("", "")).toBe(1);
  });

  it("is 0 when one side is empty", () => {
    expect(levenshteinSimilarity("abc", "")).toBe(0);
  });

  it("normalizes by the longer string", () => {
    // lev("kitten","sitting") === 3, max length 7
    expect(round(levenshteinSimilarity("kitten", "sitting"))).toBe(round(1 - 3 / 7));
  });

  it("is symmetric", () => {
    expect(levenshteinSimilarity("career", "carrer")).toBe(
      levenshteinSimilarity("carrer", "career")
    );
  });
});

describe("jaro / jaroWinkler", () => {
  // Reference values from the standard Jaro-Winkler literature. These pin the
  // implementation to published numbers rather than to whatever it happens to
  // produce today.
  const cases = [
    ["MARTHA", "MARHTA", 0.9444, 0.9611],
    ["DIXON", "DICKSONX", 0.7667, 0.8133],
    ["DWAYNE", "DUANE", 0.8222, 0.84],
    ["JELLYFISH", "SMELLYFISH", 0.8963, 0.8963],
    ["CRATE", "TRACE", 0.7333, 0.7333],
  ];

  it.each(cases)("jaro(%s, %s) === %f", (a, b, expected) => {
    expect(round(jaro(a, b))).toBe(expected);
  });

  it.each(cases)("jaroWinkler(%s, %s) === %f", (a, b, _j, expected) => {
    expect(round(jaroWinkler(a, b))).toBe(expected);
  });

  it("returns 1 for identical and 0 when either side is empty", () => {
    expect(jaro("abc", "abc")).toBe(1);
    expect(jaro("", "abc")).toBe(0);
    expect(jaro("", "")).toBe(1);
  });

  it("does not apply the prefix boost below the boost threshold", () => {
    // Two dissimilar strings: JW must equal plain Jaro.
    expect(jaroWinkler("abcdef", "zzzzzz")).toBe(jaro("abcdef", "zzzzzz"));
  });
});

describe("jaccard / containment", () => {
  it("handles empty sets by convention", () => {
    expect(jaccard([], [])).toBe(1);
    expect(jaccard(["a"], [])).toBe(0);
    expect(containment([], [])).toBe(1);
  });

  it("computes the standard index", () => {
    expect(jaccard(["a", "b"], ["b", "c"])).toBe(1 / 3);
  });

  it("containment rewards subset relationships that jaccard punishes", () => {
    const a = ["fall", "career", "fair"];
    const b = ["fall", "career", "fair", "day", "two", "engineering"];
    expect(containment(a, b)).toBe(1);
    expect(jaccard(a, b)).toBeLessThan(0.6);
  });

  it("is symmetric", () => {
    expect(jaccard(["a", "b"], ["b", "c"])).toBe(jaccard(["b", "c"], ["a", "b"]));
    expect(containment(["a"], ["a", "b"])).toBe(containment(["a", "b"], ["a"]));
  });
});

describe("tokenSetSimilarity", () => {
  it("is order independent", () => {
    expect(tokenSetSimilarity("Career Fair Fall", "Fall Career Fair")).toBe(1);
  });

  it("tolerates one side carrying extra words", () => {
    expect(
      tokenSetSimilarity(
        "Fall Career Fair",
        "Fall Career Fair - Day 2: Engineering and Technology"
      )
    ).toBe(1);
  });

  it("converges after abbreviation expansion", () => {
    expect(tokenSetSimilarity("CS Career Fair", "Computer Science Career Fair")).toBe(1);
  });

  it("separates events that differ in a discriminating token", () => {
    expect(tokenSetSimilarity("Spring Concert", "Fall Concert")).toBeLessThan(0.7);
  });

  it("returns 1 for two empties and 0 when only one is empty", () => {
    expect(tokenSetSimilarity("", "")).toBe(1);
    expect(tokenSetSimilarity("career fair", "")).toBe(0);
  });
});

describe("tokenSortSimilarity", () => {
  it("is order independent but penalises extra words", () => {
    expect(tokenSortSimilarity("Career Fair Fall", "Fall Career Fair")).toBe(1);
    expect(
      tokenSortSimilarity("Fall Career Fair", "Fall Career Fair Day Two")
    ).toBeLessThan(1);
  });
});

describe("trigramSimilarity", () => {
  it("is 1 for canonically identical text", () => {
    expect(trigramSimilarity("Newcomb Hall, Rm 389", "Newcomb Hall Room 389")).toBe(1);
  });

  it("tolerates a single-character typo", () => {
    expect(trigramSimilarity("Entrepreneurship", "Entrepeneurship")).toBeGreaterThan(0.7);
  });

  it("drops sharply for unrelated text", () => {
    expect(trigramSimilarity("Career Fair", "Yoga on the Lawn")).toBeLessThan(0.15);
  });
});

describe("tokenJaccard / tokenContainment", () => {
  it("operate on content tokens", () => {
    expect(tokenContainment("Career Fair", "The Career Fair Event")).toBe(1);
    expect(tokenJaccard("Career Fair", "Career Fair")).toBe(1);
  });
});

describe("acronymSimilarity", () => {
  it("recognises an initialism of the other side", () => {
    expect(acronymSimilarity("ISO", "International Studies Office")).toBe(1);
    expect(acronymSimilarity("Society of Women Engineers", "SWE")).toBe(1);
    expect(acronymSimilarity("NSBE", "National Society of Black Engineers")).toBe(1);
  });

  it("returns null when neither side has acronym shape", () => {
    expect(acronymSimilarity("Capital One", "Deloitte")).toBeNull();
    expect(acronymSimilarity("Chess Club", "Photography Club")).toBeNull();
  });

  it("returns null for a long single token that is not acronym-shaped", () => {
    expect(acronymSimilarity("Deloitte", "Capital One Financial")).toBeNull();
  });

  it("scores a near-miss initialism below 1", () => {
    const s = acronymSimilarity("SWEX", "Society of Women Engineers");
    expect(s).not.toBeNull();
    expect(s).toBeGreaterThan(0.5);
    expect(s).toBeLessThan(1);
  });
});

describe("residualAnalysis", () => {
  const analyse = (a, b) => residualAnalysis(tokenize(a), tokenize(b));

  it("reports no contradiction when one side is simply a superset", () => {
    const r = analyse("Fall Career Fair", "Fall Career Fair | UVA Career Center");
    expect(r.contradictions).toBe(0);
    expect(r.ratio).toBe(0);
  });

  it("reports a contradiction when each side asserts a different token", () => {
    const r = analyse("Fall Involvement Fair", "Spring Involvement Fair");
    expect(r.contradictions).toBe(1);
    expect(r.unmatchedA).toContain("fall");
    expect(r.unmatchedB).toContain("spring");
  });

  it("treats typos as variants, not contradictions", () => {
    expect(analyse("Entrepreneurship Series", "Entrepeneurship Series").contradictions).toBe(0);
  });

  it("treats plurals as variants, not contradictions", () => {
    expect(analyse("Alumni Networking Night", "Alumni Networking Nights").contradictions).toBe(0);
  });

  it("catches a bound negation prefix as a contradiction", () => {
    const r = analyse("Interview Skills for Technical Roles", "Interview Skills for Non-Technical Roles");
    expect(r.contradictions).toBe(1);
  });

  it("is deterministic across repeated calls", () => {
    const a = "Hackathon Workshop Track: Frontend";
    const b = "Hackathon Workshop Track: Backend";
    const first = analyse(a, b);
    for (let i = 0; i < 20; i++) {
      expect(analyse(a, b)).toEqual(first);
    }
  });
});
