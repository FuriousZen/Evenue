const axios = require("axios");
const ical = require("ical");

async function fetchIcs(url) {
  const res = await axios.get(url, {
    headers: { "User-Agent": "EvenueScraper/1.0" },
  });
  return res.data;
}

function normalizeIcsEvents(icsText, { sourceName, sourceUrl, tags = [] }) {
  const parsed = ical.parseICS(icsText);
  const events = [];

  for (const key of Object.keys(parsed)) {
    const item = parsed[key];
    if (item.type !== "VEVENT") continue;

    const title = item.summary || "Untitled event";
    const startTime = item.start ? new Date(item.start).toISOString() : null;
    if (!startTime) continue;

    const endTime = item.end ? new Date(item.end).toISOString() : null;

    events.push({
      title,
      description: item.description || "",
      startTime,
      endTime,
      location: item.location || "",
      org: "",
      sourceName,
      sourceUrl, // the feed url is fine for v1; later you can store item.url if present
      tags,
    });
  }

  return events;
}

module.exports = { fetchIcs, normalizeIcsEvents };