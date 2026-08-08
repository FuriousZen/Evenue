import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  SOURCES,
  loadRegistry,
  validateSource,
  enabledSources,
  deadSources,
  selectSources,
  probeUrl,
  RegistryError,
} = require("../../src/registry.js");

describe("registry contents", () => {
  it("registers at least 40 enabled sources", () => {
    expect(enabledSources().length).toBeGreaterThanOrEqual(40);
  });

  it("covers at least 40 distinct institutions", () => {
    const institutions = new Set(enabledSources().map((s) => s.institution));
    expect(institutions.size).toBeGreaterThanOrEqual(40);
  });

  it("has unique ids", () => {
    const ids = SOURCES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("uses more than one adapter", () => {
    const adapters = new Set(enabledSources().map((s) => s.adapter));
    expect(adapters.size).toBeGreaterThanOrEqual(3);
  });

  it("gives every dead source a written reason", () => {
    for (const source of deadSources()) {
      expect(source.deadReason, `${source.id} is disabled but has no deadReason`).toBeTruthy();
      expect(source.deadReason.length).toBeGreaterThan(10);
    }
  });

  it("keeps dead sources out of the enabled set", () => {
    const enabledIds = new Set(enabledSources().map((s) => s.id));
    for (const source of deadSources()) expect(enabledIds.has(source.id)).toBe(false);
  });

  it("includes career/job-fair tagged sources", () => {
    expect(selectSources({ tag: "career" }).length).toBeGreaterThanOrEqual(5);
  });

  it("uses https everywhere", () => {
    for (const source of SOURCES) {
      const url = source.baseUrl ?? source.url;
      expect(url.startsWith("https://"), `${source.id} is not https`).toBe(true);
    }
  });
});

describe("validateSource", () => {
  const base = {
    id: "x",
    institution: "Test University",
    name: "Test",
    adapter: "ics",
    url: "https://example.edu/cal.ics",
  };

  it("accepts a well-formed source and applies defaults", () => {
    const s = validateSource(base, 0);
    expect(s.enabled).toBe(true);
    expect(s.tags).toEqual([]);
    expect(s.region).toBe("unknown");
  });

  it("rejects a missing required field", () => {
    expect(() => validateSource({ ...base, name: "" }, 0)).toThrow(RegistryError);
    expect(() => validateSource({ ...base, id: undefined }, 0)).toThrow(/required string field/);
  });

  it("rejects an unknown adapter", () => {
    expect(() => validateSource({ ...base, adapter: "rss" }, 0)).toThrow(/unknown adapter/);
  });

  it("requires baseUrl for localist/tribe and url for ics/html", () => {
    expect(() => validateSource({ ...base, adapter: "localist" }, 0)).toThrow(/requires a "baseUrl"/);
    expect(() =>
      validateSource({ id: "y", institution: "T", name: "T", adapter: "html" }, 0)
    ).toThrow(/requires a "url"/);
  });

  it("rejects a trailing slash on baseUrl", () => {
    expect(() =>
      validateSource(
        { ...base, adapter: "localist", baseUrl: "https://calendar.example.edu/" },
        0
      )
    ).toThrow(/must not end with/);
  });

  it("rejects a non-http protocol", () => {
    expect(() => validateSource({ ...base, url: "ftp://example.edu/x.ics" }, 0)).toThrow(/http/);
  });

  it("rejects an unparseable URL", () => {
    expect(() => validateSource({ ...base, url: "not a url" }, 0)).toThrow(/not a valid URL/);
  });
});

describe("loadRegistry", () => {
  it("rejects duplicate ids", () => {
    const dup = {
      sources: [
        { id: "a", institution: "I", name: "N", adapter: "ics", url: "https://e.edu/a.ics" },
        { id: "a", institution: "I", name: "N", adapter: "ics", url: "https://e.edu/b.ics" },
      ],
    };
    expect(() => loadRegistry(dup)).toThrow(/duplicate source id/);
  });

  it("rejects a malformed registry", () => {
    expect(() => loadRegistry({})).toThrow(RegistryError);
    expect(() => loadRegistry(null)).toThrow(RegistryError);
  });
});

describe("probeUrl", () => {
  it("builds the Localist events endpoint", () => {
    expect(probeUrl({ adapter: "localist", baseUrl: "https://calendar.x.edu" })).toBe(
      "https://calendar.x.edu/api/2/events?days=1&pp=1"
    );
  });

  it("builds the Tribe REST endpoint", () => {
    expect(probeUrl({ adapter: "tribe", baseUrl: "https://x.edu" })).toBe(
      "https://x.edu/wp-json/tribe/events/v1/events?per_page=1"
    );
  });

  it("returns the direct url for ics and html", () => {
    expect(probeUrl({ adapter: "ics", url: "https://x.edu/c.ics" })).toBe("https://x.edu/c.ics");
    expect(probeUrl({ adapter: "html", url: "https://x.edu/events" })).toBe("https://x.edu/events");
  });
});

describe("selectSources", () => {
  it("filters by adapter, tag and region", () => {
    expect(selectSources({ adapter: "ics" }).every((s) => s.adapter === "ics")).toBe(true);
    expect(selectSources({ tag: "career" }).every((s) => s.tags.includes("career"))).toBe(true);
    expect(selectSources({ region: "VA" }).every((s) => s.region === "VA")).toBe(true);
  });

  it("returns everything enabled with no filter", () => {
    expect(selectSources().length).toBe(enabledSources().length);
  });
});
