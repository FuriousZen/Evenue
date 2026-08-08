#!/usr/bin/env node
"use strict";

/**
 * Probe every registered source and record what actually happened.
 *
 *   npm run verify:sources            # probe all, write src/registry-status.json
 *   npm run verify:sources -- --tag career
 *   npm run verify:sources -- --adapter ics
 *
 * This exists so the claim "N campus sources" can never be a guess. The
 * generated `registry-status.json` is committed, timestamped, and lists every
 * source that FAILED alongside every source that worked -- a dead feed is
 * reported as dead, not quietly dropped from the denominator.
 */

const fs = require("node:fs");
const path = require("node:path");

const { SOURCES, probeUrl } = require("../src/registry");
const { createFetcher } = require("../src/fetcher");
const { mapConcurrent } = require("../src/pipeline");

const OUTPUT = path.join(__dirname, "..", "src", "registry-status.json");

/**
 * Decide whether a probe response actually looks like the feed we expect.
 * A 200 that returns the site's HTML 404 page is a failure, not a success --
 * several universities do exactly this.
 *
 * @param {object} source
 * @param {{data: any, headers: object}} response
 * @returns {{ok: boolean, detail: string, itemCount: number|null}}
 */
function inspect(source, response) {
  const contentType = String(response.headers?.["content-type"] ?? "");
  const body = response.data;

  switch (source.adapter) {
    case "localist": {
      if (!contentType.includes("json")) {
        return { ok: false, detail: `expected JSON, got ${contentType || "unknown"}`, itemCount: null };
      }
      const parsed = typeof body === "string" ? safeJson(body) : body;
      if (!parsed || !Array.isArray(parsed.events)) {
        return { ok: false, detail: "no `events` array in response", itemCount: null };
      }
      return { ok: true, detail: "localist api/2/events", itemCount: parsed.events.length };
    }
    case "tribe": {
      if (!contentType.includes("json")) {
        return { ok: false, detail: `expected JSON, got ${contentType || "unknown"}`, itemCount: null };
      }
      const parsed = typeof body === "string" ? safeJson(body) : body;
      if (!parsed || !Array.isArray(parsed.events)) {
        return { ok: false, detail: "no `events` array in response", itemCount: null };
      }
      return {
        ok: true,
        detail: `tribe rest, total=${parsed.total ?? "?"}`,
        itemCount: parsed.events.length,
      };
    }
    case "ics": {
      const text = typeof body === "string" ? body : String(body ?? "");
      if (!text.includes("BEGIN:VCALENDAR")) {
        return {
          ok: false,
          detail: `not an iCalendar document (content-type ${contentType || "unknown"})`,
          itemCount: null,
        };
      }
      const count = (text.match(/BEGIN:VEVENT/g) ?? []).length;
      return { ok: true, detail: "iCalendar", itemCount: count };
    }
    case "html": {
      const text = typeof body === "string" ? body : String(body ?? "");
      if (!/<html/i.test(text)) {
        return { ok: false, detail: "response is not HTML", itemCount: null };
      }
      return { ok: true, detail: `html ${text.length} bytes`, itemCount: null };
    }
    default:
      return { ok: false, detail: `unknown adapter ${source.adapter}`, itemCount: null };
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const args = { concurrency: 8 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tag") args.tag = argv[++i];
    else if (argv[i] === "--adapter") args.adapter = argv[++i];
    else if (argv[i] === "--concurrency") args.concurrency = Number(argv[++i]);
    else if (argv[i] === "--json") args.json = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const targets = SOURCES.filter((s) => {
    if (args.adapter && s.adapter !== args.adapter) return false;
    if (args.tag && !s.tags.includes(args.tag)) return false;
    return true;
  });

  const fetcher = createFetcher({ timeoutMs: 25_000, retries: 1, minHostIntervalMs: 400 });

  if (!args.json) {
    process.stderr.write(`Probing ${targets.length} sources (concurrency ${args.concurrency})...\n`);
  }

  const records = await mapConcurrent(targets, args.concurrency, async (source) => {
    const url = probeUrl(source);
    const startedAt = Date.now();
    try {
      const response = await fetcher.get(url, { responseType: "text" });
      const verdict = inspect(source, response);
      const record = {
        id: source.id,
        institution: source.institution,
        name: source.name,
        adapter: source.adapter,
        region: source.region,
        tags: source.tags,
        enabled: source.enabled !== false,
        deadReason: source.deadReason ?? null,
        probeUrl: url,
        reachable: verdict.ok,
        httpStatus: response.status,
        itemCount: verdict.itemCount,
        detail: verdict.detail,
        elapsedMs: Date.now() - startedAt,
        error: verdict.ok ? null : verdict.detail,
      };
      if (!args.json) {
        process.stderr.write(
          `${verdict.ok ? "OK  " : "FAIL"} ${source.id.padEnd(34)} ${String(response.status).padEnd(4)} ${verdict.itemCount ?? "-"} items  ${verdict.ok ? "" : verdict.detail}\n`
        );
      }
      return record;
    } catch (error) {
      const record = {
        id: source.id,
        institution: source.institution,
        name: source.name,
        adapter: source.adapter,
        region: source.region,
        tags: source.tags,
        enabled: source.enabled !== false,
        deadReason: source.deadReason ?? null,
        probeUrl: url,
        reachable: false,
        httpStatus: error?.status ?? null,
        itemCount: null,
        detail: null,
        elapsedMs: Date.now() - startedAt,
        error: `${error?.code ?? "ERR"}: ${error?.message ?? String(error)}`,
      };
      if (!args.json) {
        process.stderr.write(
          `FAIL ${source.id.padEnd(34)} ${String(error?.status ?? "-").padEnd(4)} ${record.error}\n`
        );
      }
      return record;
    }
  });

  const active = records.filter((r) => r.enabled);
  const reachable = active.filter((r) => r.reachable);
  const unreachable = active.filter((r) => !r.reachable);

  // Sources already marked dead in the registry. Probed anyway: if one of
  // them starts working, we want to know rather than leave it disabled
  // forever.
  const knownDead = records.filter((r) => !r.enabled);
  const revived = knownDead.filter((r) => r.reachable);

  const report = {
    generatedBy: "apps/scraper/scripts/verify-sources.js",
    generatedAt: new Date().toISOString(),
    filter: { tag: args.tag ?? null, adapter: args.adapter ?? null },
    totals: {
      registered: records.length,
      active: active.length,
      reachable: reachable.length,
      unreachable: unreachable.length,
      knownDead: knownDead.length,
      revivedKnownDead: revived.length,
      totalItemsSeen: reachable.reduce((sum, r) => sum + (r.itemCount ?? 0), 0),
      byAdapter: countBy(reachable, "adapter"),
      institutionsReachable: new Set(reachable.map((r) => r.institution)).size,
    },
    sources: records.sort((a, b) => a.id.localeCompare(b.id)),
  };

  // Only overwrite the committed status file on a full, unfiltered run.
  if (!args.tag && !args.adapter) {
    fs.writeFileSync(OUTPUT, `${JSON.stringify(report, null, 2)}\n`);
    if (!args.json) process.stderr.write(`\nWrote ${OUTPUT}\n`);
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stderr.write(
      `\n${reachable.length}/${active.length} active sources reachable across ${report.totals.institutionsReachable} institutions; ${report.totals.totalItemsSeen} items visible in the probe window.\n` +
        `${knownDead.length} registered sources are marked dead and excluded from that count.\n`
    );
    if (unreachable.length > 0) {
      process.stderr.write(
        `UNEXPECTEDLY unreachable (mark these dead or fix them): ${unreachable.map((r) => r.id).join(", ")}\n`
      );
    }
    if (revived.length > 0) {
      process.stderr.write(
        `Known-dead sources that now respond (consider re-enabling): ${revived.map((r) => r.id).join(", ")}\n`
      );
    }
  }

  // Non-zero exit when an ACTIVE source is broken, so CI notices rot.
  if (unreachable.length > 0) process.exitCode = 1;
}

function countBy(rows, key) {
  const out = {};
  for (const row of rows) out[row[key]] = (out[row[key]] ?? 0) + 1;
  return out;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
