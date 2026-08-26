import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/**
 * API base.
 *
 * Defaults to the SAME-ORIGIN path `/api`, which nginx proxies to the API
 * Service inside the cluster. That matters for two reasons:
 *
 *  1. There is no CORS request, so no preflight and no origin allowlist to
 *     maintain.
 *  2. A static production build has its environment baked in at BUILD time.
 *     Compiling `VITE_API_BASE=http://localhost:3000` into the bundle would
 *     work only on the machine that built it; every other user's browser
 *     would try to call their own localhost.
 *
 * VITE_API_BASE is available as an override for local `vite dev`.
 */
const API_BASE = import.meta.env.VITE_API_BASE || "/api";

const RANGES = [
  { value: "7", label: "Next 7 days" },
  { value: "30", label: "Next 30 days" },
  { value: "90", label: "Next 90 days" },
  { value: "all", label: "All time" },
];

/**
 * Categories are the scraper's registry tags (apps/scraper/src/sources.json),
 * which every event from a source carries in addition to whatever tags the
 * feed itself used. They are sent as a `tag` filter alongside the free-form
 * tag select; the API requires every tag given.
 */
const CATEGORIES = [
  { value: "", label: "All categories" },
  { value: "job-fair", label: "Job fairs" },
  { value: "student-org", label: "Club events" },
  { value: "career", label: "Career services" },
  { value: "academic", label: "Talks and seminars" },
  { value: "campus", label: "Campus calendars" },
];

const PAGE_SIZE = 50;

/** Debounce a rapidly-changing value so typing does not fire a request per keystroke. */
function useDebounced(value, delayMs) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function formatWhen(startTime, endTime) {
  if (!startTime) return "";
  const start = new Date(startTime);
  if (Number.isNaN(start.getTime())) return "";
  const date = start.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const time = start.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (!endTime) return `${date}, ${time}`;
  const end = new Date(endTime);
  if (Number.isNaN(end.getTime())) return `${date}, ${time}`;
  return `${date}, ${time} – ${end.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

export default function App() {
  const [events, setEvents] = useState([]);
  const [meta, setMeta] = useState({ sources: [], tags: [], totalEvents: 0 });
  const [stats, setStats] = useState(null);

  const [q, setQ] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [category, setCategory] = useState("");
  const [tag, setTag] = useState("");
  const [range, setRange] = useState("30");
  const [page, setPage] = useState(0);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tookMs, setTookMs] = useState(null);

  const debouncedQ = useDebounced(q, 300);

  // Abort the previous request when filters change, so a slow response cannot
  // land after a newer one and overwrite it.
  const inFlight = useRef(null);

  const queryString = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", String(PAGE_SIZE));
    params.set("skip", String(page * PAGE_SIZE));
    params.set("range", range);
    if (debouncedQ.trim()) params.set("q", debouncedQ.trim());
    if (sourceName) params.set("sourceName", sourceName);
    if (category) params.append("tag", category);
    if (tag && tag !== category) params.append("tag", tag);
    return params.toString();
  }, [debouncedQ, sourceName, category, tag, range, page]);

  const loadEvents = useCallback(async () => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;

    setLoading(true);
    setError("");
    try {
      const started = performance.now();
      const res = await fetch(`${API_BASE}/events?${queryString}`, {
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Events request failed: HTTP ${res.status}`);
      const body = await res.json();
      // The API returns an envelope {events, count, limit, skip, tookMs},
      // not a bare array.
      setEvents(Array.isArray(body.events) ? body.events : []);
      setTookMs(Math.round(performance.now() - started));
    } catch (e) {
      if (e.name === "AbortError") return;
      setError(e.message || String(e));
      setEvents([]);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [queryString]);

  useEffect(() => {
    loadEvents();
  }, [loadEvents]);

  useEffect(() => {
    // Metadata and stats are non-fatal: the list still works without them.
    fetch(`${API_BASE}/meta`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => body && setMeta(body))
      .catch(() => {});
    fetch(`${API_BASE}/stats`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => body && setStats(body))
      .catch(() => {});
  }, []);

  // Any filter change resets paging; otherwise a narrow filter on page 5
  // renders an empty list that looks like a bug.
  useEffect(() => {
    setPage(0);
  }, [debouncedQ, sourceName, category, tag, range]);

  return (
    <div className="app">
      <header className="header">
        <h1>Evenue</h1>
        <p className="tagline">Aggregated university job fairs, club events and campus calendars</p>
        {stats && (
          <dl className="stats">
            <div>
              <dt>Events</dt>
              <dd>{stats.canonicalEvents.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Sources</dt>
              <dd>{stats.distinctSources.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Duplicates merged</dt>
              <dd>{stats.duplicatesMerged.toLocaleString()}</dd>
            </div>
          </dl>
        )}
      </header>

      <form className="controls" onSubmit={(e) => e.preventDefault()} role="search">
        <label className="field field--grow">
          <span>Search</span>
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="career fair, robotics, info session…"
            aria-label="Search events"
          />
        </label>

        <label className="field">
          <span>Source</span>
          <select value={sourceName} onChange={(e) => setSourceName(e.target.value)}>
            <option value="">All sources</option>
            {meta.sources.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>Category</span>
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            {CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>Tag</span>
          <select value={tag} onChange={(e) => setTag(e.target.value)}>
            <option value="">All tags</option>
            {meta.tags.slice(0, 300).map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>When</span>
          <select value={range} onChange={(e) => setRange(e.target.value)}>
            {RANGES.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
      </form>

      <div className="status" aria-live="polite">
        {loading && <span>Loading…</span>}
        {!loading && error && <span className="status--error">Error: {error}</span>}
        {!loading && !error && (
          <span>
            {events.length === 0
              ? "No events match these filters."
              : `Showing ${events.length} event${events.length === 1 ? "" : "s"}`}
            {tookMs !== null && !error ? ` · ${tookMs} ms` : ""}
          </span>
        )}
      </div>

      <ul className="events">
        {events.map((event) => (
          <li key={event._id} className="event">
            <div className="event__when">{formatWhen(event.startTime, event.endTime)}</div>
            <h2 className="event__title">
              {event.sourceUrl ? (
                <a href={event.sourceUrl} target="_blank" rel="noreferrer noopener">
                  {event.title}
                </a>
              ) : (
                event.title
              )}
            </h2>
            {event.org && <div className="event__org">{event.org}</div>}
            {event.location && <div className="event__location">{event.location}</div>}
            {event.description && <p className="event__description">{event.description}</p>}

            <div className="event__footer">
              {/* Provenance: which feeds contributed to this canonical event.
                  This is the visible payoff of deduplication: one row
                  instead of three, with all three sources still credited. */}
              {Array.isArray(event.sources) && event.sources.length > 0 ? (
                <span className="badges">
                  {event.sources.map((s) => (
                    <span className="badge" key={`${s.sourceId}-${s.sourceUrl}`}>
                      {s.sourceName}
                    </span>
                  ))}
                </span>
              ) : (
                <span className="badges">
                  <span className="badge">{event.sourceName}</span>
                </span>
              )}
              {event.duplicateCount > 0 && (
                <span className="badge badge--merged">
                  merged from {event.duplicateCount + 1} listings
                </span>
              )}
            </div>
          </li>
        ))}
      </ul>

      <nav className="pager">
        <button type="button" disabled={page === 0 || loading} onClick={() => setPage((p) => Math.max(0, p - 1))}>
          ← Previous
        </button>
        <span>Page {page + 1}</span>
        <button
          type="button"
          disabled={events.length < PAGE_SIZE || loading}
          onClick={() => setPage((p) => p + 1)}
        >
          Next →
        </button>
      </nav>
    </div>
  );
}
