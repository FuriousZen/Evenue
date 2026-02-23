const axios = require("axios");
const cheerio = require("cheerio");
const { URL } = require("url");

const SOURCE_TYPE = process.env.SOURCE_TYPE || "html";
const API_BASE = process.env.API_BASE || "http://localhost:3000";
const SOURCE_URL = process.env.SOURCE_URL; // you will set this
const SOURCE_NAME = process.env.SOURCE_NAME || "UVA Source";

function must(val, name) {
  if (!val) {
    console.error(`Missing required env var: ${name}`);
    process.exit(1);
  }
}

function isValidEvent(ev) {
  if (!ev.title || ev.title.trim().length < 3) return false;
  if (!ev.sourceUrl || !ev.sourceUrl.startsWith("http")) return false;
  const d = new Date(ev.startTime);
  if (isNaN(d.getTime())) return false;
  return true;
}

async function postEvent(ev) {
  const res = await axios.post(`${API_BASE}/events`, ev, {
    headers: { "Content-Type": "application/json" },
  });
  return res.data;
}

/**
 * Example parser: YOU will tweak selectors per site.
 * For v1, just prove the pipeline: extract a title + date and post it.
 */
function parseEventsFromHtml(html) {
  const $ = cheerio.load(html);
  const items = [];

  // Try The Events Calendar (common WP plugin)
  const nodes = $(".tribe-events-calendar-list__event, .tribe-events-list__event-row, article.tribe-events-calendar-list__event");

  if (nodes.length > 0) {
    nodes.each((_, el) => {
      const titleEl =
        $(el).find(".tribe-events-calendar-list__event-title a").first() ||
        $(el).find(".tribe-events-list-event-title a").first() ||
        $(el).find("a").first();

      const title = titleEl.text().trim();
      const href = titleEl.attr("href");

      const dateText =
        $(el).find("time").first().attr("datetime") ||
        $(el).find(".tribe-event-date-start").text().trim() ||
        $(el).find(".tribe-events-calendar-list__event-date-tag-datetime").text().trim();

      const location =
        $(el).find(".tribe-events-calendar-list__event-venue").text().trim() ||
        $(el).find(".tribe-events-venue-details").text().trim() ||
        "";

      if (!title || !href) return;

      // If datetime attribute exists, it’s usually ISO and safe.
      // If not, we’ll fall back to "now+7days" so the pipeline still works.
      let startTime = null;
      if (dateText) {
        const d = new Date(dateText);
        if (!isNaN(d.getTime())) startTime = d.toISOString();
      }
      if (!startTime) {
        startTime = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      }
      if (/skip to main content|about us|mission|staff directory|board/i.test(title)) return;

      items.push({
        title,
        startTime,
        location,
        org: "",
        sourceName: SOURCE_NAME,
        sourceUrl: href.startsWith("http") ? href : new URL(href, SOURCE_URL).toString(),
        tags: ["scraped", "alumni"],
      });
    });

    // Don’t spam while testing
    return items.slice(0, 20);
  }

  // Fallback: try to find “event-ish” articles/cards
  $("article, .event, .calendar-item, .tribe-events").each((_, el) => {
    const a = $(el).find("a").first();
    const title = a.text().trim();
    const href = a.attr("href");
    if (!title || !href) return;

    items.push({
      title,
      startTime: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      location: "",
      org: "",
      sourceName: SOURCE_NAME,
      sourceUrl: href.startsWith("http") ? href : new URL(href, SOURCE_URL).toString(),
      tags: ["scraped"],
    });
  });

  return items.slice(0, 20);
}

async function main() {
  must(SOURCE_URL, "SOURCE_URL");

  console.log(`Source type: ${SOURCE_TYPE}`);
  console.log(`Scraping: ${SOURCE_URL}`);
  console.log(`Posting to API: ${API_BASE}`);

  // ---- NEW: ICS mode ----
  if (SOURCE_TYPE === "ics") {
    const { fetchIcs, normalizeIcsEvents } = require("./sources/ics");

    const icsText = await fetchIcs(SOURCE_URL);
    const events = normalizeIcsEvents(icsText, {
      sourceName: SOURCE_NAME,
      sourceUrl: SOURCE_URL,
      tags: ["ics"],
    });

    console.log(`Extracted ${events.length} ICS events`);

    let upserted = 0;
    for (const ev of events.slice(0, 50)) {
      try {
        const result = await postEvent(ev);
        if (result.upserted) upserted++;
        console.log(`✅ ${ev.title} (upserted=${result.upserted})`);
      } catch (e) {
        console.warn(`⚠️ Failed: ${ev.title}`);
        console.warn("   message:", e.message);
        console.warn("   code:", e.code);
        if (e.response) {
          console.warn("   status:", e.response.status);
          console.warn("   data:", typeof e.response.data === "string" ? e.response.data : JSON.stringify(e.response.data));
        } else {
          console.warn("   no response received (network/connection/DNS/CORS not relevant in Node)");
        }
      }
    }

    console.log(`Done. Upserted: ${upserted}/${Math.min(events.length, 50)}`);
    return; // IMPORTANT: don't run HTML scraping after ICS
  }

  // ---- Existing HTML mode (your current code) ----
  const { data: html } = await axios.get(SOURCE_URL, {
    headers: { "User-Agent": "EvenueScraper/1.0" },
  });

  const events = parseEventsFromHtml(html);
  console.log("Sample extracted event:", events[0]);
  console.log(`Extracted ${events.length} candidate events`);

  let upserted = 0;
  for (const ev of events) {
    if (!isValidEvent(ev)) {
      console.warn(`⚠️ Skipping invalid event: ${ev.title} | ${ev.startTime} | ${ev.sourceUrl}`);
      continue;
    }
    try {
      const result = await postEvent(ev);
      if (result.upserted) upserted++;
      console.log(`✅ ${ev.title} (upserted=${result.upserted})`);
    } catch (e) {
      console.warn(`⚠️ Failed: ${ev.title}`);
      console.warn("   message:", e.message);
      console.warn("   code:", e.code);
      if (e.response) {
        console.warn("   status:", e.response.status);
        console.warn("   data:", typeof e.response.data === "string" ? e.response.data : JSON.stringify(e.response.data));
      } else {
        console.warn("   no response received (network/connection/DNS/CORS not relevant in Node)");
      }
    }
  }

  console.log(`Done. Upserted: ${upserted}/${events.length}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});