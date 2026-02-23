const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { MongoClient } = require("mongodb");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const MONGO_URI =
  process.env.MONGO_URI || "mongodb://admin:password@localhost:27017";

const DB_NAME = process.env.DB_NAME || "evenue";
const EVENTS_COLLECTION = "events";

let db, events;

// Normalize for dedupe key
function norm(s) {
  return (s || "").toLowerCase().trim().replace(/\s+/g, " ");
}

// Deterministic dedupe key
function dedupeKey(e) {
  const base = [
    norm(e.title),
    new Date(e.startTime).toISOString(),
    norm(e.location),
    norm(e.org),
  ].join("|");
  return crypto.createHash("sha256").update(base).digest("hex");
}

async function connectMongo() {
  const client = new MongoClient(MONGO_URI);
  await client.connect();
  db = client.db(DB_NAME);
  events = db.collection(EVENTS_COLLECTION);

  // Indexes
  await events.createIndex({ dedupeKey: 1 }, { unique: true });
  await events.createIndex({ startTime: 1 });
  await events.createIndex({ title: "text", description: "text", location: "text" });

  console.log(`✅ Connected to MongoDB: ${DB_NAME}`);
}

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

// Upsert one event
app.post("/events", async (req, res) => {
  try {
    const e = req.body;

    if (!e.title || !e.startTime || !e.sourceUrl) {
      return res.status(400).json({
        error: "Missing required fields: title, startTime, sourceUrl",
      });
    }

    const now = new Date();
    const doc = {
      title: e.title,
      description: e.description || "",
      startTime: new Date(e.startTime),
      endTime: e.endTime ? new Date(e.endTime) : null,
      location: e.location || "",
      org: e.org || "",
      tags: Array.isArray(e.tags) ? e.tags : [],
      sourceName: e.sourceName || "unknown",
      sourceUrl: e.sourceUrl,
      updatedAt: now,
    };

    doc.dedupeKey = dedupeKey(doc);

    const result = await events.updateOne(
      { dedupeKey: doc.dedupeKey },
      {
        $set: doc,
        $setOnInsert: { createdAt: now },
      },
      { upsert: true }
    );

    res.json({
      ok: true,
      upserted: !!result.upsertedId,
      dedupeKey: doc.dedupeKey,
    });
  } catch (err) {
    // If unique index collision happens unexpectedly
    res.status(500).json({ error: err.message });
  }
});

app.get("/events", async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || "50", 10), 200);

  const q = (req.query.q || "").trim();
  const sourceName = (req.query.sourceName || "").trim();
  const tag = (req.query.tag || "").trim();
  const range = (req.query.range || "30").trim(); // "7", "30", "all"

  const filter = {};

  if (q) filter.$text = { $search: q };
  if (sourceName) filter.sourceName = sourceName;
  if (tag) filter.tags = tag;

  // upcoming date window
  if (range !== "all") {
    const days = parseInt(range, 10);
    if (!isNaN(days)) {
      const now = new Date();
      const to = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
      filter.startTime = { $gte: now, $lte: to };
    }
  }

  const docs = await events
    .find(filter)
    .sort({ startTime: 1 })
    .limit(limit)
    .toArray();

  res.json(docs);
});

app.get("/meta", async (req, res) => {
  const sources = await events.distinct("sourceName");
  const tags = await events.distinct("tags");
  res.json({ sources: sources.sort(), tags: tags.sort() });
});

app.get("/whoami", (req, res) => {
  res.json({ pod: process.env.HOSTNAME });
});

connectMongo()
  .then(() => {
    app.listen(PORT, () => console.log(`🚀 API listening on http://localhost:${PORT}`));
  })
  .catch((e) => {
    console.error("Mongo connection failed:", e);
    process.exit(1);
  });