import { useEffect, useState } from "react";

const API_BASE = import.meta.env.VITE_API_BASE || "http://localhost:3000";

export default function App() {
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);

  async function loadEvents() {
    try {
      const res = await fetch(`${API_BASE}/events?limit=50`);
      const data = await res.json();
      setEvents(data);
    } catch (err) {
      console.error("Failed to fetch events:", err);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadEvents();
  }, []);

  return (
    <div style={{ padding: 40, fontFamily: "sans-serif" }}>
      <h1>Evenue</h1>
      <h3>Aggregated University Events</h3>

      {loading && <p>Loading...</p>}

      {!loading && events.length === 0 && <p>No events found.</p>}

      <ul>
        {events.map((e) => (
          <li key={e._id} style={{ marginBottom: 20 }}>
            <strong>{e.title}</strong>
            <div>{e.org}</div>
            <div>{e.location}</div>
            <div>
              {e.startTime
                ? new Date(e.startTime).toLocaleString()
                : ""}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}