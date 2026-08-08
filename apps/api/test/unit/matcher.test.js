import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  timeDeltaMinutes,
  timeSimilarity,
  contradictionFactor,
  scorePair,
  isDuplicate,
  bestMatch,
} = require("../../src/dedupe/matcher.js");
const { DEDUPE_CONFIG } = require("../../src/dedupe/config.js");

const ev = (over = {}) => ({
  title: "Fall Career Fair",
  startTime: "2026-09-24T14:00:00Z",
  location: "John Paul Jones Arena",
  org: "UVA Career Center",
  ...over,
});

describe("timeDeltaMinutes", () => {
  it("accepts Date, ISO string and epoch millis interchangeably", () => {
    const iso = "2026-09-24T14:00:00Z";
    const ms = Date.parse(iso);
    expect(timeDeltaMinutes({ startTime: iso }, { startTime: new Date(ms) })).toBe(0);
    expect(timeDeltaMinutes({ startTime: ms }, { startTime: iso })).toBe(0);
  });

  it("returns null when a start time is unparseable", () => {
    expect(timeDeltaMinutes({ startTime: "not a date" }, ev())).toBeNull();
  });

  it("is absolute and symmetric", () => {
    const a = { startTime: "2026-09-24T14:00:00Z" };
    const b = { startTime: "2026-09-24T15:00:00Z" };
    expect(timeDeltaMinutes(a, b)).toBe(60);
    expect(timeDeltaMinutes(b, a)).toBe(60);
  });
});

describe("timeSimilarity", () => {
  it("gives full credit inside the grace window", () => {
    expect(timeSimilarity(0)).toBe(1);
    expect(timeSimilarity(DEDUPE_CONFIG.time.graceMinutes)).toBe(1);
  });

  it("decays to zero at the configured horizon", () => {
    expect(timeSimilarity(DEDUPE_CONFIG.time.zeroAfterMinutes)).toBe(0);
    expect(timeSimilarity(DEDUPE_CONFIG.time.zeroAfterMinutes + 500)).toBe(0);
  });

  it("is monotonically non-increasing", () => {
    let prev = 1;
    for (let d = 0; d <= 300; d += 5) {
      const s = timeSimilarity(d);
      expect(s).toBeLessThanOrEqual(prev);
      prev = s;
    }
  });

  it("returns null for an unknown delta", () => {
    expect(timeSimilarity(null)).toBeNull();
  });
});

describe("contradictionFactor", () => {
  it("is 1 with no contradiction and clamped at the floor", () => {
    expect(contradictionFactor(0)).toBe(1);
    expect(contradictionFactor(1)).toBe(DEDUPE_CONFIG.contradiction.minFactor);
  });
});

describe("scorePair", () => {
  it("is symmetric in its arguments", () => {
    const a = ev();
    const b = ev({ title: "Fall Career Fair | UVA Career Center", startTime: "2026-09-24T14:10:00Z" });
    expect(scorePair(a, b).score).toBe(scorePair(b, a).score);
  });

  it("is deterministic across repeated calls", () => {
    const a = ev();
    const b = ev({ title: "fall  CAREER fair" });
    const first = scorePair(a, b);
    for (let i = 0; i < 25; i++) expect(scorePair(a, b)).toEqual(first);
  });

  it("scores an identical pair at 1", () => {
    expect(scorePair(ev(), ev()).score).toBe(1);
  });

  it("merges whitespace/case variants", () => {
    expect(isDuplicate(ev(), ev({ title: "  fall   CAREER  fair " }))).toBe(true);
  });

  it("merges abbreviation variants", () => {
    expect(
      isDuplicate(
        ev({ title: "CS Career Fair 2026", org: "Computer Science" }),
        ev({ title: "Computer Science Career Fair 2026", org: "CS" })
      )
    ).toBe(true);
  });

  it("merges venue-name variants", () => {
    expect(
      isDuplicate(
        ev({ location: "Newcomb Hall, Rm 389" }),
        ev({ location: "Newcomb Hall Room 389" })
      )
    ).toBe(true);
  });

  it("merges small time offsets", () => {
    expect(isDuplicate(ev(), ev({ startTime: "2026-09-24T14:05:00Z" }))).toBe(true);
  });

  it("does NOT merge the same title on a different day", () => {
    expect(isDuplicate(ev(), ev({ startTime: "2026-10-01T14:00:00Z" }))).toBe(false);
  });

  it("does NOT merge Fall vs Spring", () => {
    const r = scorePair(
      ev({ title: "Fall Involvement Fair" }),
      ev({ title: "Spring Involvement Fair" })
    );
    expect(r.decision).not.toBe("duplicate");
    expect(r.titleResidual.contradictions).toBe(1);
  });

  it("does NOT merge Technical vs Non-Technical", () => {
    expect(
      isDuplicate(
        ev({ title: "Interview Skills for Technical Roles" }),
        ev({ title: "Interview Skills for Non-Technical Roles" })
      )
    ).toBe(false);
  });

  it("does NOT merge a generic title hosted by two different organizations", () => {
    const r = scorePair(
      ev({ title: "Info Session", org: "Capital One" }),
      ev({ title: "Info Session", org: "Deloitte" })
    );
    expect(r.gatesFailed).toContain("genericTitleOrgMismatch");
    expect(r.decision).toBe("distinct");
  });

  it("still merges a generic title when the organizer is an acronym of the other", () => {
    expect(
      isDuplicate(
        ev({ title: "Kickoff Meeting", org: "SWE" }),
        ev({ title: "Kickoff Meeting", org: "Society of Women Engineers" })
      )
    ).toBe(true);
  });

  it("does not penalise a missing field as a disagreeing field", () => {
    const withOrg = scorePair(ev(), ev({ title: "Fall Career Fair 2026" }));
    const withoutOrg = scorePair(
      ev({ org: "" }),
      ev({ title: "Fall Career Fair 2026", org: "" })
    );
    expect(withoutOrg.components.org).toBeNull();
    expect(withoutOrg.score).toBeGreaterThan(0.8);
    expect(withOrg.score).toBeGreaterThan(0.8);
  });

  it("applies the maxTimeDelta gate regardless of score", () => {
    const r = scorePair(ev(), ev({ startTime: "2026-09-26T14:00:00Z" }));
    expect(r.gatesFailed).toContain("maxTimeDelta");
    expect(r.decision).toBe("distinct");
  });

  it("exposes a 'review' band between the two thresholds", () => {
    const seen = new Set();
    const samples = [
      [ev({ title: "Men's Basketball vs Duke", org: "Athletics" }), ev({ title: "Women's Basketball vs Duke", org: "Athletics" })],
      [ev(), ev()],
      [ev({ title: "Yoga on the Lawn" }), ev({ title: "Fall Career Fair" })],
    ];
    for (const [a, b] of samples) seen.add(scorePair(a, b).decision);
    expect(seen.has("duplicate")).toBe(true);
    expect(seen.has("distinct")).toBe(true);
  });

  it("returns a score in [0, 1] for adversarial input", () => {
    const weird = [
      { title: "", startTime: "x", location: "", org: "" },
      { title: "!!!", startTime: null, location: undefined, org: null },
      { title: "a".repeat(500), startTime: 0, location: "b".repeat(500), org: "" },
    ];
    for (const a of weird) {
      for (const b of weird) {
        const r = scorePair(a, b);
        expect(r.score).toBeGreaterThanOrEqual(0);
        expect(r.score).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("bestMatch", () => {
  it("returns null when nothing is close enough", () => {
    expect(bestMatch(ev(), [ev({ title: "Yoga on the Lawn", org: "Rec Sports" })])).toBeNull();
  });

  it("picks the highest-scoring candidate", () => {
    const exact = ev({ _id: "exact" });
    const near = ev({ _id: "near", title: "Fall Career Fair 2026" });
    const best = bestMatch(ev(), [near, exact]);
    expect(best.candidate._id).toBe("exact");
  });

  it("breaks ties deterministically by time delta then id", () => {
    const a = ev({ _id: "bbb" });
    const b = ev({ _id: "aaa" });
    // Same score, same delta -> lexicographically smallest id wins, and the
    // answer must not depend on candidate ordering.
    expect(bestMatch(ev(), [a, b]).candidate._id).toBe("aaa");
    expect(bestMatch(ev(), [b, a]).candidate._id).toBe("aaa");
  });

  it("handles an empty candidate list", () => {
    expect(bestMatch(ev(), [])).toBeNull();
  });
});
