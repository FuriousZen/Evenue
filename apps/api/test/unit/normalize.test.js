import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  normalizeText,
  canonicalize,
  tokenize,
  tokenizeOrdered,
  ngrams,
  stripDiacritics,
  expandAbbreviations,
  lightStem,
  initials,
} = require("../../src/dedupe/normalize.js");

describe("normalizeText", () => {
  it("returns an empty string for nullish input", () => {
    expect(normalizeText(null)).toBe("");
    expect(normalizeText(undefined)).toBe("");
    expect(normalizeText("")).toBe("");
  });

  it("casefolds and collapses whitespace", () => {
    expect(normalizeText("  Fall   CAREER  Fair ")).toBe("fall career fair");
  });

  it("strips diacritics", () => {
    expect(normalizeText("Café Résumé")).toBe("cafe resume");
    expect(stripDiacritics("naïve")).toBe("naive");
  });

  it("normalizes typographic punctuation before stripping it", () => {
    expect(normalizeText("Panel — Consulting")).toBe("panel consulting");
    expect(normalizeText("“What I Wish” Panel")).toBe("what i wish panel");
    expect(normalizeText("Dean’s List")).toBe("dean list");
  });

  it("treats a non-breaking space as a space", () => {
    expect(normalizeText("Career Fair")).toBe("career fair");
  });

  it("expands & to 'and' and w/ to 'with'", () => {
    expect(normalizeText("Arts & Sciences")).toBe("arts and sciences");
    expect(normalizeText("Coffee w/ Alumni")).toBe("coffee with alumni");
  });

  it("collapses dotted acronyms but leaves 'Dr. Smith' as two tokens", () => {
    expect(normalizeText("Ph.D. Programs")).toBe("phd programs");
    expect(normalizeText("PhD Programs")).toBe("phd programs");
    expect(normalizeText("i.Lab")).toBe("ilab");
    expect(normalizeText("iLab")).toBe("ilab");
    expect(normalizeText("Dr. Smith")).toBe("dr smith");
    expect(normalizeText("Dr Smith")).toBe("dr smith");
  });

  it("binds negating prefixes to their stem so they cannot look like extra words", () => {
    expect(normalizeText("Non-Technical Roles")).toBe("nontechnical roles");
    expect(normalizeText("Non Technical Roles")).toBe("nontechnical roles");
    expect(normalizeText("NonTechnical Roles")).toBe("nontechnical roles");
  });

  it("does not bind prefixes to non-word or very short following tokens", () => {
    // The rule requires 3+ following letters, so a number or a 2-letter token
    // is left as its own token rather than glued on.
    expect(normalizeText("Pre 21 Mixer")).toBe("pre 21 mixer");
    expect(normalizeText("Co ed Soccer")).toBe("co ed soccer");
  });

  it("is idempotent", () => {
    const once = normalizeText("  Café  &  Résumé — Ph.D.  ");
    expect(normalizeText(once)).toBe(once);
  });
});

describe("expandAbbreviations", () => {
  it("expands single-token abbreviations", () => {
    expect(expandAbbreviations("cs career fair")).toBe("computer science career fair");
    expect(expandAbbreviations("newcomb hall rm 389")).toBe("newcomb hall room 389");
  });

  it("expands multi-word abbreviations before single tokens", () => {
    expect(expandAbbreviations("infosession")).toBe("information session");
  });

  it("leaves unknown tokens alone", () => {
    expect(expandAbbreviations("newcomb hall")).toBe("newcomb hall");
  });
});

describe("canonicalize", () => {
  it("makes abbreviated and expanded titles converge", () => {
    expect(canonicalize("CS Career Fair 2026")).toBe(
      canonicalize("Computer Science Career Fair 2026")
    );
    expect(canonicalize("Robotics Club GBM")).toBe(
      canonicalize("Robotics Club General Body Meeting")
    );
    expect(canonicalize("Newcomb Hall, Rm 389")).toBe(
      canonicalize("Newcomb Hall Room 389")
    );
  });

  it("does NOT collapse genuinely different events", () => {
    expect(canonicalize("Fall Career Fair")).not.toBe(canonicalize("Spring Career Fair"));
  });
});

describe("tokenize", () => {
  it("removes stopwords and boilerplate, dedupes and sorts", () => {
    expect(tokenize("The Career Fair Event and the Career Fair")).toEqual([
      "career",
      "fair",
    ]);
  });

  it("can keep stopwords and boilerplate on request", () => {
    expect(tokenize("the event", { keepStopwords: true, keepBoilerplate: true })).toEqual([
      "event",
      "the",
    ]);
  });

  it("returns [] for empty input", () => {
    expect(tokenize("")).toEqual([]);
    expect(tokenize(null)).toEqual([]);
  });

  it("is order-independent", () => {
    expect(tokenize("Career Fair Fall")).toEqual(tokenize("Fall Career Fair"));
  });
});

describe("tokenizeOrdered", () => {
  it("preserves source order", () => {
    expect(tokenizeOrdered("Society of Women Engineers")).toEqual([
      "society",
      "women",
      "engineers",
    ]);
  });
});

describe("ngrams", () => {
  it("pads short input with a sentinel so it still yields grams", () => {
    const g = ngrams("ab", 3);
    expect([...g]).toEqual(["##a", "#ab", "ab#", "b##"]);
  });

  it("returns an empty set for empty input", () => {
    expect(ngrams("").size).toBe(0);
  });

  it("marks word boundaries", () => {
    expect([...ngrams("a b", 3)].some((g) => g.includes("_"))).toBe(true);
  });
});

describe("lightStem", () => {
  it("normalizes simple plurals", () => {
    expect(lightStem("nights")).toBe("night");
    expect(lightStem("deans")).toBe("dean");
    expect(lightStem("students")).toBe("student");
    expect(lightStem("classes")).toBe("class");
    expect(lightStem("societies")).toBe("society");
  });

  it("leaves short tokens and double-s endings alone", () => {
    expect(lightStem("cs")).toBe("cs");
    expect(lightStem("class")).toBe("class");
  });
});

describe("initials", () => {
  it("builds an acronym from content tokens, skipping stopwords", () => {
    expect(initials("International Studies Office")).toBe("iso");
    expect(initials("Society of Women Engineers")).toBe("swe");
    expect(initials("National Society of Black Engineers")).toBe("nsbe");
  });
});
