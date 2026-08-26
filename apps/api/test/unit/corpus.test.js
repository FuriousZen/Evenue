import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  mulberry32,
  registryTags,
  generateCorpus,
  evaluateClustering,
} = require("../../src/lib/corpus.js");

/** The tags perf/k6/lib/workload.js filters by; each must exist in the corpus. */
const WORKLOAD_TAGS = ["career", "job-fair", "student-org", "campus", "academic"];

describe("mulberry32", () => {
  it("is deterministic for a given seed", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    for (let i = 0; i < 100; i++) expect(a()).toBe(b());
  });

  it("produces different streams for different seeds", () => {
    expect(mulberry32(1)()).not.toBe(mulberry32(2)());
  });

  it("stays inside [0, 1)", () => {
    const rng = mulberry32(7);
    for (let i = 0; i < 5000; i++) {
      const v = rng();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});

describe("generateCorpus", () => {
  const corpus = generateCorpus({ seed: 20260808, distinctEvents: 300 });

  it("is reproducible for a given seed", () => {
    const again = generateCorpus({ seed: 20260808, distinctEvents: 300 });
    expect(again.listings).toEqual(corpus.listings);
  });

  it("differs for a different seed", () => {
    const other = generateCorpus({ seed: 999, distinctEvents: 300 });
    expect(other.listings).not.toEqual(corpus.listings);
  });

  it("labels every listing with its truth group", () => {
    for (const listing of corpus.listings) {
      expect(typeof listing.truthGroup).toBe("string");
      expect(listing.truthGroup).toMatch(/^g\d+$/);
    }
  });

  it("produces more listings than distinct events", () => {
    const groups = new Set(corpus.listings.map((l) => l.truthGroup));
    expect(groups.size).toBe(300);
    expect(corpus.listings.length).toBeGreaterThan(300);
    expect(corpus.stats.duplicateListings).toBe(corpus.listings.length - 300);
  });

  it("emits listings that pass the API's own validation rules", () => {
    for (const listing of corpus.listings) {
      expect(listing.title.trim().length).toBeGreaterThanOrEqual(3);
      expect(Number.isNaN(Date.parse(listing.startTime))).toBe(false);
      expect(listing.sourceUrl).toMatch(/^https?:\/\//);
      expect(Date.parse(listing.endTime)).toBeGreaterThanOrEqual(Date.parse(listing.startTime));
    }
  });

  it("shuffles, so duplicates do not arrive consecutively", () => {
    // If the corpus were unshuffled, every duplicate would immediately follow
    // its original and the pipeline would be tested under unrealistically
    // favourable arrival order.
    let adjacent = 0;
    for (let i = 1; i < corpus.listings.length; i++) {
      if (corpus.listings[i].truthGroup === corpus.listings[i - 1].truthGroup) adjacent++;
    }
    expect(adjacent / corpus.listings.length).toBeLessThan(0.1);
  });

  it("actually perturbs the duplicates rather than copying them verbatim", () => {
    const byGroup = new Map();
    for (const listing of corpus.listings) {
      if (!byGroup.has(listing.truthGroup)) byGroup.set(listing.truthGroup, []);
      byGroup.get(listing.truthGroup).push(listing);
    }
    const multi = [...byGroup.values()].filter((g) => g.length > 1);
    expect(multi.length).toBeGreaterThan(20);

    const perturbed = multi.filter((group) =>
      group.some((l) => l.title !== group[0].title || l.location !== group[0].location)
    );
    // The great majority of multi-listing groups must show some variation.
    expect(perturbed.length / multi.length).toBeGreaterThan(0.7);
  });

  it("spreads events across the requested span", () => {
    const days = new Set(corpus.listings.map((l) => l.startTime.slice(0, 10)));
    expect(days.size).toBeGreaterThan(60);
  });

  it("carries the registry-style tags the scraper would stamp on real listings", () => {
    for (const listing of corpus.listings) {
      expect(listing.tags).toContain("campus");
    }
    const withTag = (tag) => corpus.listings.filter((l) => l.tags.includes(tag)).length;
    for (const tag of WORKLOAD_TAGS) {
      // The k6 filter share picks one of these at random; every one of them
      // must return something or the load test measures empty responses.
      expect(withTag(tag), tag).toBeGreaterThan(0);
    }
    expect(withTag("job-fair")).toBeLessThanOrEqual(withTag("career"));
  });
});

describe("registryTags", () => {
  it("marks fairs as both career and job-fair", () => {
    expect(registryTags("Job Fair", false)).toEqual(["campus", "career", "job-fair"]);
  });

  it("marks club-hosted events as student-org", () => {
    expect(registryTags("General Body Meeting", true)).toEqual(["campus", "student-org"]);
  });

  it("marks talks as academic", () => {
    expect(registryTags("Colloquium", false)).toEqual(["campus", "academic"]);
  });
});

describe("evaluateClustering", () => {
  it("scores a perfect clustering as 1/1", () => {
    const result = evaluateClustering([
      { truthGroup: "a", clusterId: "1" },
      { truthGroup: "a", clusterId: "1" },
      { truthGroup: "b", clusterId: "2" },
      { truthGroup: "b", clusterId: "2" },
    ]);
    expect(result.precision).toBe(1);
    expect(result.recall).toBe(1);
    expect(result.f1).toBe(1);
    expect(result.tp).toBe(2);
    expect(result.fp).toBe(0);
    expect(result.fn).toBe(0);
  });

  it("penalises an over-merge as a precision loss", () => {
    // Two different events collapsed into one cluster.
    const result = evaluateClustering([
      { truthGroup: "a", clusterId: "1" },
      { truthGroup: "b", clusterId: "1" },
    ]);
    expect(result.truePairs).toBe(0);
    expect(result.predictedPairs).toBe(1);
    expect(result.fp).toBe(1);
    expect(result.precision).toBe(0);
  });

  it("penalises an over-split as a recall loss", () => {
    const result = evaluateClustering([
      { truthGroup: "a", clusterId: "1" },
      { truthGroup: "a", clusterId: "2" },
    ]);
    expect(result.truePairs).toBe(1);
    expect(result.predictedPairs).toBe(0);
    expect(result.fn).toBe(1);
    expect(result.recall).toBe(0);
    expect(result.precision).toBe(1); // nothing wrong was predicted
  });

  it("counts pairs, so one miss in a large group costs several", () => {
    // A true group of 4 split 3+1 loses 3 of its 6 pairs.
    const result = evaluateClustering([
      { truthGroup: "a", clusterId: "1" },
      { truthGroup: "a", clusterId: "1" },
      { truthGroup: "a", clusterId: "1" },
      { truthGroup: "a", clusterId: "2" },
    ]);
    expect(result.truePairs).toBe(6);
    expect(result.tp).toBe(3);
    expect(result.fn).toBe(3);
    expect(result.recall).toBe(0.5);
  });

  it("handles singleton clusters without dividing by zero", () => {
    const result = evaluateClustering([{ truthGroup: "a", clusterId: "1" }]);
    expect(result.precision).toBe(1);
    expect(result.recall).toBe(1);
    expect(Number.isNaN(result.f1)).toBe(false);
  });

  it("handles an empty input", () => {
    const result = evaluateClustering([]);
    expect(result.truePairs).toBe(0);
    expect(result.predictedPairs).toBe(0);
    expect(Number.isNaN(result.f1)).toBe(false);
  });
});
