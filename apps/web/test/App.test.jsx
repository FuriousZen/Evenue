import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "../src/App.jsx";

/**
 * The dashboard's contract with the API is the thing worth testing here: the
 * API returns an ENVELOPE `{events, count, limit, skip, tookMs}`, and reading
 * that body as a bare array (`setEvents(await res.json())`) silently renders
 * nothing. Several of these tests exist specifically to catch that class of
 * bug.
 */

const EVENTS = [
  {
    _id: "1",
    title: "Fall Career Fair",
    startTime: "2026-09-24T14:00:00.000Z",
    endTime: "2026-09-24T18:00:00.000Z",
    location: "John Paul Jones Arena",
    org: "UVA Career Center",
    description: "Meet employers.",
    sourceName: "Career Center Feed",
    sourceUrl: "https://example.edu/e/1",
    sources: [
      { sourceId: "a", sourceName: "Career Center Feed", sourceUrl: "https://example.edu/e/1" },
      { sourceId: "b", sourceName: "Campus Calendar", sourceUrl: "https://other.edu/e/1" },
    ],
    duplicateCount: 1,
  },
  {
    _id: "2",
    title: "Robotics Club Meeting",
    startTime: "2026-09-25T23:00:00.000Z",
    endTime: null,
    location: "Thornton Hall E316",
    org: "Robotics Club",
    sourceName: "Student Orgs Portal",
    sourceUrl: "https://example.edu/e/2",
    sources: [],
    duplicateCount: 0,
  },
];

const META = { sources: ["Career Center Feed", "Student Orgs Portal"], tags: ["career", "club", "job-fair"], totalEvents: 2 };
const STATS = { canonicalEvents: 1482, duplicatesMerged: 96, listingsSeen: 1578, duplicateReductionRate: 0.0608, distinctSources: 12 };

/** Record every URL fetched so tests can assert on the query string. */
let requestedUrls;

function mockFetch({ events = EVENTS, status = 200 } = {}) {
  requestedUrls = [];
  return vi.fn(async (url) => {
    requestedUrls.push(String(url));
    const respond = (body, s = 200) => ({
      ok: s >= 200 && s < 300,
      status: s,
      json: async () => body,
    });
    if (String(url).includes("/meta")) return respond(META);
    if (String(url).includes("/stats")) return respond(STATS);
    if (status !== 200) return respond({ error: "boom" }, status);
    return respond({ events, count: events.length, limit: 50, skip: 0, tookMs: 4 });
  });
}

beforeEach(() => {
  globalThis.fetch = mockFetch();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("App rendering", () => {
  it("reads events from the response envelope, not a bare array", async () => {
    render(<App />);
    expect(await screen.findByText("Fall Career Fair")).toBeInTheDocument();
    expect(screen.getByText("Robotics Club Meeting")).toBeInTheDocument();
  });

  it("renders venue and organizer", async () => {
    render(<App />);
    expect(await screen.findByText("John Paul Jones Arena")).toBeInTheDocument();
    expect(screen.getByText("UVA Career Center")).toBeInTheDocument();
  });

  it("links each event to its source and opens it safely", async () => {
    render(<App />);
    const link = await screen.findByRole("link", { name: "Fall Career Fair" });
    expect(link).toHaveAttribute("href", "https://example.edu/e/1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
  });

  it("credits every contributing source on a merged event", async () => {
    render(<App />);
    await screen.findByText("Fall Career Fair");
    expect(screen.getByText("Campus Calendar")).toBeInTheDocument();
    expect(screen.getByText("merged from 2 listings")).toBeInTheDocument();
  });

  it("falls back to sourceName when no provenance array is present", async () => {
    render(<App />);
    const heading = await screen.findByText("Robotics Club Meeting");
    // Scope to the event card: "Student Orgs Portal" is also an <option> in
    // the source filter, so an unscoped query is ambiguous.
    const card = heading.closest("li");
    expect(within(card).getByText("Student Orgs Portal")).toBeInTheDocument();
    expect(within(card).queryByText(/merged from/)).toBeNull();
  });

  it("shows the corpus stats banner", async () => {
    render(<App />);
    expect(await screen.findByText("1,482")).toBeInTheDocument();
    expect(screen.getByText("96")).toBeInTheDocument();
  });

  it("shows an empty state rather than a blank page", async () => {
    globalThis.fetch = mockFetch({ events: [] });
    render(<App />);
    expect(await screen.findByText(/No events match these filters/)).toBeInTheDocument();
  });

  it("surfaces an API error instead of failing silently", async () => {
    globalThis.fetch = mockFetch({ status: 500 });
    render(<App />);
    expect(await screen.findByText(/Error: .*HTTP 500/)).toBeInTheDocument();
  });

  it("survives a metadata failure without breaking the list", async () => {
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).includes("/meta") || String(url).includes("/stats")) {
        throw new Error("network down");
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ events: EVENTS, count: 2, limit: 50, skip: 0 }),
      };
    });
    render(<App />);
    expect(await screen.findByText("Fall Career Fair")).toBeInTheDocument();
  });
});

describe("query construction", () => {
  it("requests the default 30-day window on first load", async () => {
    render(<App />);
    await screen.findByText("Fall Career Fair");
    const eventsUrl = requestedUrls.find((u) => u.includes("/events?"));
    expect(eventsUrl).toContain("range=30");
    expect(eventsUrl).toContain("limit=50");
    expect(eventsUrl).toContain("skip=0");
  });

  it("uses the same-origin /api base by default so no CORS is needed", async () => {
    render(<App />);
    await screen.findByText("Fall Career Fair");
    expect(requestedUrls.every((u) => u.startsWith("/api/"))).toBe(true);
  });

  it("debounces typing into a single request", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<App />);
    await screen.findByText("Fall Career Fair");

    const before = requestedUrls.filter((u) => u.includes("q=")).length;
    await user.type(screen.getByLabelText("Search events"), "career");
    await vi.advanceTimersByTimeAsync(400);

    await waitFor(() => {
      const queries = requestedUrls.filter((u) => u.includes("q="));
      expect(queries.length).toBeGreaterThan(before);
      // Six keystrokes must not produce six requests.
      expect(queries.length).toBeLessThan(6);
      expect(queries.at(-1)).toContain("q=career");
    });
    vi.useRealTimers();
  });

  it("applies the source filter", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText("Fall Career Fair");

    await user.selectOptions(screen.getByLabelText(/Source/i), "Student Orgs Portal");
    await waitFor(() => {
      expect(requestedUrls.at(-1)).toContain("sourceName=Student+Orgs+Portal");
    });
  });

  it("applies the range filter", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText("Fall Career Fair");

    await user.selectOptions(screen.getByLabelText(/When/i), "all");
    await waitFor(() => expect(requestedUrls.at(-1)).toContain("range=all"));
  });

  it("offers job fairs and club events as categories", async () => {
    render(<App />);
    await screen.findByText("Fall Career Fair");
    const select = screen.getByLabelText(/Category/i);
    expect(within(select).getByRole("option", { name: "Job fairs" })).toHaveValue("job-fair");
    expect(within(select).getByRole("option", { name: "Club events" })).toHaveValue("student-org");
  });

  it("sends the chosen category as a tag filter", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText("Fall Career Fair");

    await user.selectOptions(screen.getByLabelText(/Category/i), "job-fair");
    await waitFor(() => expect(requestedUrls.at(-1)).toContain("tag=job-fair"));
    expect(requestedUrls.at(-1)).toContain("skip=0");
  });

  it("combines a category with a tag, without repeating the same value", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText("Fall Career Fair");

    await user.selectOptions(screen.getByLabelText(/Category/i), "job-fair");
    await user.selectOptions(screen.getByLabelText(/^Tag/i), "career");
    await waitFor(() => {
      const url = new URL(requestedUrls.at(-1), "http://x");
      expect(url.searchParams.getAll("tag")).toEqual(["job-fair", "career"]);
    });

    await user.selectOptions(screen.getByLabelText(/^Tag/i), "job-fair");
    await waitFor(() => {
      const url = new URL(requestedUrls.at(-1), "http://x");
      expect(url.searchParams.getAll("tag")).toEqual(["job-fair"]);
    });
  });
});

describe("paging", () => {
  it("disables Previous on the first page", async () => {
    render(<App />);
    await screen.findByText("Fall Career Fair");
    expect(screen.getByRole("button", { name: /Previous/ })).toBeDisabled();
  });

  it("disables Next when the page is not full", async () => {
    render(<App />);
    await screen.findByText("Fall Career Fair");
    // Only 2 events returned against a page size of 50.
    expect(screen.getByRole("button", { name: /Next/ })).toBeDisabled();
  });

  it("advances skip when Next is pressed on a full page", async () => {
    const full = Array.from({ length: 50 }, (_, i) => ({ ...EVENTS[0], _id: `x${i}`, title: `Event ${i}` }));
    globalThis.fetch = mockFetch({ events: full });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText("Event 0");

    await user.click(screen.getByRole("button", { name: /Next/ }));
    await waitFor(() => expect(requestedUrls.at(-1)).toContain("skip=50"));
    expect(screen.getByText("Page 2")).toBeInTheDocument();
  });

  it("resets to page 1 when a filter changes", async () => {
    const full = Array.from({ length: 50 }, (_, i) => ({ ...EVENTS[0], _id: `x${i}`, title: `Event ${i}` }));
    globalThis.fetch = mockFetch({ events: full });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText("Event 0");

    await user.click(screen.getByRole("button", { name: /Next/ }));
    await waitFor(() => expect(screen.getByText("Page 2")).toBeInTheDocument());

    await user.selectOptions(screen.getByLabelText(/When/i), "7");
    await waitFor(() => expect(screen.getByText("Page 1")).toBeInTheDocument());
    await waitFor(() => expect(requestedUrls.at(-1)).toContain("skip=0"));
  });
});

describe("accessibility", () => {
  it("exposes a search landmark and labelled controls", async () => {
    render(<App />);
    await screen.findByText("Fall Career Fair");
    expect(screen.getByRole("search")).toBeInTheDocument();
    expect(screen.getByLabelText("Search events")).toBeInTheDocument();
    expect(screen.getByLabelText(/Source/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/When/i)).toBeInTheDocument();
  });

  it("announces loading and result-count changes politely", async () => {
    render(<App />);
    const status = document.querySelector('[aria-live="polite"]');
    expect(status).toBeTruthy();
    await waitFor(() => expect(within(status).getByText(/Showing 2 events/)).toBeInTheDocument());
  });

  it("gives every event a heading", async () => {
    render(<App />);
    await screen.findByText("Fall Career Fair");
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(2);
  });
});
