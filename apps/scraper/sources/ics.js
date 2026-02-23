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

    events.push({
      title,
      description: item.description || "",
      startTime,
      endTime: item.end ? new Date(item.end).toISOString() : null,
      location: item.location || "",
      org: "",
      sourceName,
      sourceUrl,
      tags,
    });
  }

  return events;
}

module.exports = { fetchIcs, normalizeIcsEvents };