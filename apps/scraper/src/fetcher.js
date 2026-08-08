"use strict";

/**
 * HTTP layer for the scraper: timeouts, bounded retries with exponential
 * backoff + jitter, per-host rate limiting, and a polite User-Agent.
 *
 * These are the properties that separate "a script that hits 90 university
 * websites" from "a script that gets our IP blocked by 90 university
 * websites".
 */

const axios = require("axios");

const DEFAULT_USER_AGENT =
  "EvenueScraper/2.0 (+https://github.com/FuriousZen/Evenue; campus event aggregation; contact via repo issues)";

const DEFAULTS = Object.freeze({
  timeoutMs: 20_000,
  retries: 2,
  backoffBaseMs: 500,
  backoffMaxMs: 8_000,
  /** Minimum gap between two requests to the same host. */
  minHostIntervalMs: 1_000,
  maxContentLength: 32 * 1024 * 1024,
  userAgent: DEFAULT_USER_AGENT,
});

/**
 * HTTP statuses worth retrying. 4xx other than 408/425/429 are the server
 * telling us we are wrong; retrying those is just abuse.
 */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 522, 524]);

/** Transport-level error codes worth retrying. */
const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EPIPE",
  "ENETUNREACH",
  "ERR_NETWORK",
]);

class HttpError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number|null, code?: string|null, url: string, attempts: number}} meta
   */
  constructor(message, meta) {
    super(message);
    this.name = "HttpError";
    this.status = meta.status ?? null;
    this.code = meta.code ?? null;
    this.url = meta.url;
    this.attempts = meta.attempts;
  }
}

/**
 * Per-host politeness gate. Serializes requests to a given host so that a
 * high scraper concurrency never turns into a burst against one institution.
 */
class HostRateLimiter {
  /** @param {number} minIntervalMs */
  constructor(minIntervalMs = DEFAULTS.minHostIntervalMs) {
    this.minIntervalMs = minIntervalMs;
    /** @type {Map<string, Promise<void>>} */
    this.chains = new Map();
  }

  /**
   * @param {string} host
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   * @template T
   */
  schedule(host, task) {
    const previous = this.chains.get(host) ?? Promise.resolve();
    // Chain onto the previous request for this host, then wait out the gap.
    const gated = previous
      .catch(() => {})
      .then(() => task());
    // The chain advances even if the task rejects, otherwise one failure
    // would wedge every future request to that host.
    const next = gated
      .catch(() => {})
      .then(() => sleep(this.minIntervalMs));
    this.chains.set(host, next);
    return gated;
  }
}

/** @param {number} ms */
function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Full-jitter exponential backoff (AWS "Exponential Backoff and Jitter").
 * Randomness here is a feature -- synchronized retries across many sources
 * would recreate the thundering herd we are trying to avoid.
 *
 * @param {number} attempt zero-based
 * @param {{backoffBaseMs: number, backoffMaxMs: number}} opts
 * @param {() => number} [rng] injectable for deterministic tests
 * @returns {number} delay in ms
 */
function backoffDelay(attempt, opts, rng = Math.random) {
  const exponential = Math.min(
    opts.backoffMaxMs,
    opts.backoffBaseMs * 2 ** attempt
  );
  return Math.floor(rng() * exponential);
}

/**
 * Should this failure be retried?
 * @param {unknown} error
 * @returns {boolean}
 */
function isRetryable(error) {
  const status = error?.response?.status;
  if (typeof status === "number") return RETRYABLE_STATUS.has(status);
  const code = error?.code;
  return typeof code === "string" && RETRYABLE_CODES.has(code);
}

/**
 * Honour `Retry-After` when the server sends one (seconds or HTTP-date).
 * @param {unknown} error
 * @returns {number|null} milliseconds, or null
 */
function retryAfterMs(error) {
  const header = error?.response?.headers?.["retry-after"];
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - Date.now());
}

/**
 * Create a fetcher bound to a rate limiter and a set of defaults.
 *
 * @param {Partial<typeof DEFAULTS> & {client?: import('axios').AxiosInstance,
 *   limiter?: HostRateLimiter, rng?: () => number, sleepFn?: (ms:number)=>Promise<void>}} [options]
 */
function createFetcher(options = {}) {
  const config = { ...DEFAULTS, ...options };
  const limiter = options.limiter ?? new HostRateLimiter(config.minHostIntervalMs);
  const rng = options.rng ?? Math.random;
  const wait = options.sleepFn ?? sleep;
  const client =
    options.client ??
    axios.create({
      timeout: config.timeoutMs,
      maxContentLength: config.maxContentLength,
      maxBodyLength: config.maxContentLength,
      // Accept any 2xx/3xx; everything else becomes an error we can classify.
      validateStatus: (status) => status >= 200 && status < 400,
      headers: {
        "User-Agent": config.userAgent,
        "Accept-Encoding": "gzip, deflate",
      },
    });

  /**
   * GET a URL with retries and per-host rate limiting.
   *
   * @param {string} url
   * @param {{headers?: object, responseType?: string, timeoutMs?: number,
   *          retries?: number}} [reqOptions]
   * @returns {Promise<{data: any, status: number, headers: object, url: string,
   *                    attempts: number, elapsedMs: number}>}
   */
  async function get(url, reqOptions = {}) {
    const host = new URL(url).host;
    const maxRetries = reqOptions.retries ?? config.retries;
    const startedAt = Date.now();

    return limiter.schedule(host, async () => {
      let lastError;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const response = await client.get(url, {
            headers: reqOptions.headers,
            responseType: reqOptions.responseType,
            timeout: reqOptions.timeoutMs ?? config.timeoutMs,
          });
          return {
            data: response.data,
            status: response.status,
            headers: response.headers,
            url,
            attempts: attempt + 1,
            elapsedMs: Date.now() - startedAt,
          };
        } catch (error) {
          lastError = error;
          const canRetry = attempt < maxRetries && isRetryable(error);
          if (!canRetry) break;
          const delay =
            retryAfterMs(error) ??
            backoffDelay(attempt, config, rng);
          await wait(delay);
        }
      }

      throw new HttpError(
        lastError?.message ?? "request failed",
        {
          status: lastError?.response?.status ?? null,
          code: lastError?.code ?? null,
          url,
          attempts: maxRetries + 1,
        }
      );
    });
  }

  return { get, limiter, config };
}

module.exports = {
  DEFAULTS,
  DEFAULT_USER_AGENT,
  RETRYABLE_STATUS,
  RETRYABLE_CODES,
  HttpError,
  HostRateLimiter,
  createFetcher,
  backoffDelay,
  isRetryable,
  retryAfterMs,
  sleep,
};
