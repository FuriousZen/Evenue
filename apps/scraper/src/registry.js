"use strict";

/**
 * Source registry: loads and validates `sources.json`.
 *
 * The registry is data, not code, so that adding a campus is a one-line JSON
 * change rather than a code change -- but it is validated on load, because a
 * typo in a source id or an unknown adapter should fail loudly at startup
 * rather than silently drop a feed at 3am.
 */

const rawRegistry = require("./sources.json");

/** Adapters that know how to turn a source into normalized events. */
const ADAPTERS = Object.freeze(["localist", "tribe", "ics", "html"]);

/** Adapters addressed by a site root; the adapter appends the API path. */
const BASE_URL_ADAPTERS = new Set(["localist", "tribe"]);

/** Adapters addressed by one concrete URL. */
const DIRECT_URL_ADAPTERS = new Set(["ics", "html"]);

class RegistryError extends Error {
  constructor(message) {
    super(message);
    this.name = "RegistryError";
  }
}

/**
 * Validate one source descriptor.
 * @param {object} source
 * @param {number} index
 * @returns {object} the frozen, defaulted source
 */
function validateSource(source, index) {
  const where = `sources[${index}]${source?.id ? ` (${source.id})` : ""}`;

  if (!source || typeof source !== "object") {
    throw new RegistryError(`${where}: not an object`);
  }
  for (const field of ["id", "institution", "name", "adapter"]) {
    if (typeof source[field] !== "string" || source[field].trim() === "") {
      throw new RegistryError(`${where}: missing required string field "${field}"`);
    }
  }
  if (!ADAPTERS.includes(source.adapter)) {
    throw new RegistryError(
      `${where}: unknown adapter "${source.adapter}" (expected one of ${ADAPTERS.join(", ")})`
    );
  }

  const urlField = BASE_URL_ADAPTERS.has(source.adapter) ? "baseUrl" : "url";
  const urlValue = source[urlField];
  if (typeof urlValue !== "string" || urlValue === "") {
    throw new RegistryError(
      `${where}: adapter "${source.adapter}" requires a "${urlField}" field`
    );
  }
  let parsed;
  try {
    parsed = new URL(urlValue);
  } catch {
    throw new RegistryError(`${where}: "${urlField}" is not a valid URL: ${urlValue}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new RegistryError(`${where}: "${urlField}" must be http(s), got ${parsed.protocol}`);
  }
  if (BASE_URL_ADAPTERS.has(source.adapter) && urlValue.endsWith("/")) {
    throw new RegistryError(`${where}: baseUrl must not end with "/" (got ${urlValue})`);
  }

  if (source.tags !== undefined && !Array.isArray(source.tags)) {
    throw new RegistryError(`${where}: "tags" must be an array when present`);
  }

  return Object.freeze({
    tags: [],
    region: "unknown",
    enabled: true,
    deadReason: null,
    ...source,
  });
}

/**
 * Load and validate the whole registry.
 * @param {object} [raw] override for tests
 * @returns {readonly object[]}
 */
function loadRegistry(raw = rawRegistry) {
  if (!raw || !Array.isArray(raw.sources)) {
    throw new RegistryError("registry: expected an object with a `sources` array");
  }

  const seen = new Set();
  const sources = raw.sources.map((source, index) => {
    const validated = validateSource(source, index);
    if (seen.has(validated.id)) {
      throw new RegistryError(`duplicate source id "${validated.id}"`);
    }
    seen.add(validated.id);
    return validated;
  });

  return Object.freeze(sources);
}

const SOURCES = loadRegistry();

/**
 * Sources that are currently expected to work.
 * @returns {readonly object[]}
 */
function enabledSources() {
  return SOURCES.filter((s) => s.enabled !== false);
}

/**
 * Sources explicitly marked dead. Kept in the registry so that "40+ sources"
 * can never be inflated by feeds that stopped resolving.
 * @returns {readonly object[]}
 */
function deadSources() {
  return SOURCES.filter((s) => s.enabled === false);
}

/**
 * @param {{adapter?: string, tag?: string, region?: string, id?: string}} filter
 * @returns {object[]}
 */
function selectSources(filter = {}) {
  return enabledSources().filter((s) => {
    if (filter.id && s.id !== filter.id) return false;
    if (filter.adapter && s.adapter !== filter.adapter) return false;
    if (filter.region && s.region !== filter.region) return false;
    if (filter.tag && !s.tags.includes(filter.tag)) return false;
    return true;
  });
}

/**
 * The URL used to check whether a source is alive. Kept next to the registry
 * (rather than inside each adapter) so `verify-sources` and the adapters can
 * never disagree about what "reachable" means.
 *
 * @param {object} source
 * @returns {string}
 */
function probeUrl(source) {
  switch (source.adapter) {
    case "localist":
      return `${source.baseUrl}/api/2/events?days=1&pp=1`;
    case "tribe":
      return `${source.baseUrl}/wp-json/tribe/events/v1/events?per_page=1`;
    case "ics":
    case "html":
      return source.url;
    default:
      throw new RegistryError(`no probe URL for adapter "${source.adapter}"`);
  }
}

module.exports = {
  ADAPTERS,
  BASE_URL_ADAPTERS,
  DIRECT_URL_ADAPTERS,
  RegistryError,
  SOURCES,
  loadRegistry,
  validateSource,
  enabledSources,
  deadSources,
  selectSources,
  probeUrl,
};
