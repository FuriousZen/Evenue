import { useEffect, useMemo, useState } from "react";

const API_BASE = import.meta.env.VITE_API_BASE || "http://localhost:3000";

export default function App() {
  const [events, setEvents] = useState([]);
  const [meta, setMeta] = useState({ sources: [], tags: [] });

  const [q, setQ] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [tag, setTag] = useState("");
  const [range, setRange] = useState("30"); // "7" | "30" | "all"

  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  const queryString = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", "50");
    if (q.trim()) params.set("q", q.trim());
    if (sourceName) params.set("sourceName", sourceName);
    if (tag) params.set("tag", tag);
    if (range) params.set("range", range);
    return params.toString();
  }, [q, sourceName, tag, range]);

  async function loadMeta() {
    try {
      const res = await fetch(`${API_BASE}/meta`);
      if (!res.ok) throw new Error(`Meta HTTP ${res.status}`);
      setMeta(await res.json());
    } catch (e) {
      // Non-fatal; UI still works without meta dropdowns
      console.error(e);
    }
  }

  async function loadEvents() {
    setLoading(true);
    setErr("");
    try {
      const res = await fetch(`${API_BASE}/events?${queryString}`);
      if (!res.ok) throw new Error(`Events HTTP ${res.status}`);
      setEvents(await res.json());
    } catch (e) {
      setErr(e.message || String(e));
      setEvents([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadMeta();
    loadEvents();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div style={{ padding: 40, fontFamily: "sans-serif", maxWidth: 900, margin: "0 auto" }}>
      <h1 style={{ marginBottom: 0 }}>Evenue</h1>
      <h3 style={{ marginTop: 8, color: "#555" }}>Aggregated University Events</h3>

      {/* Controls */}
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 20, alignItems: "center" }}>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search title/location..."
          style={{ padding: 10, minWidth: 240, flex: "1 1 240px" }}
        />

        <select
          value={sourceName}
          onChange={(e) => setSourceName(e.target.value)}
          style={{ padding: 10, minWidth: 220 }}
        >
          <option value="">All sources</option>
          {meta.sources.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>

        <select value={tag} onChange={(e) => setTag(e.target.value)} style={{ padding: 10, minWidth: 160 }}>
          <option value="">All tags</option>
          {meta.tags.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>

        <select value={range} onChange={(e) => setRange(e.target.value)} style={{ padding: 10, minWidth: 170 }}>
          <option value="7">Next 7 days</option>
          <option value="30">Next 30 days</option>
          <option value="all">All time</option>
        </select>

        <button onClick={loadEvents} style={{ padding: "10px 14px", cursor: "pointer" }}>
          Apply
        </button>
      </div>

      {/* Status */}
      {loading && <p style={{ marginTop: 20 }}>Loading…</p>}
      {err && <p style={{ marginTop: 20, color: "crimson" }}>Error: {err}</p>}
      {!loading && !err && events.length === 0 && <p style={{ marginTop: 20 }}>No events found.</p>}

      {/* Results */}
      <ul style={{ marginTop: 20, paddingLeft: 18 }}>
        {events.map((e) => (
          <li key={e._id} style={{ marginBottom: 18 }}>
            <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
              <strong style={{ fontSize: 16 }}>{e.title}</strong>
              {e.sourceName ? <span style={{ color: "#666" }}>({e.sourceName})</span> : null}
            </div>

            <div style={{ color: "#333" }}>{e.org || ""}</div>
            <div style={{ color: "#555" }}>{e.location || ""}</div>
            <div style={{ color: "#555" }}>
              {e.startTime ? new Date(e.startTime).toLocaleString() : ""}
            </div>

            {e.sourceUrl ? (
              <a href={e.sourceUrl} target="_blank" rel="noreferrer" style={{ color: "#0a58ca" }}>
                Source
              </a>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}