"use strict";

/**
 * Error handling for Express 5.
 *
 * Two things about Express 5 shape this file, both confirmed against the
 * official migration guide:
 *
 *  - "Request middleware and handlers that return rejected promises are now
 *    handled by forwarding the rejected value as an Error to the error
 *    handling middleware." So async route handlers need no try/catch and no
 *    `.catch(next)` wrapper. There is deliberately no asyncHandler() helper
 *    here; it would be dead weight.
 *
 *  - `app.use('*', ...)` and `app.get('*')` are ILLEGAL in Express 5:
 *    path-to-regexp v8 requires wildcards to be named, and passing '*' throws
 *    at route-registration time. The documented way to write a 404 catch-all
 *    is a terminal middleware with no path at all, which is what notFound()
 *    below is.
 */

/**
 * An error with an HTTP status attached.
 */
class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {{code?: string, details?: unknown}} [meta]
   */
  constructor(status, message, meta = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = meta.code ?? null;
    this.details = meta.details ?? null;
  }
}

/**
 * Terminal 404 handler. Register AFTER all routes.
 *
 * Per the Express FAQ: "In Express, 404 responses are not the result of an
 * error, so the error-handler middleware will not capture them. All you need
 * to do is add a middleware function at the very bottom of the stack."
 *
 * @returns {import('express').RequestHandler}
 */
function notFound() {
  return (req, res) => {
    res.status(404).json({
      error: "not_found",
      message: `No route for ${req.method} ${req.path}`,
    });
  };
}

/**
 * Centralized error handler. MUST take four arguments: Express identifies
 * error handlers purely by arity, so `next` cannot be dropped even though it
 * is only used for the headers-sent case.
 *
 * Stack traces and internal messages stay out of 5xx responses unless
 * `NODE_ENV=development` or `EXPOSE_STACK=true`. Off is the safe default: a
 * misconfigured deployment that forgets to set NODE_ENV should not start
 * handing file paths to the internet.
 *
 * @param {{exposeStack?: boolean, logger?: {error: Function}}} [options]
 * @returns {import('express').ErrorRequestHandler}
 */
function errorHandler(options = {}) {
  const exposeStack = options.exposeStack ?? shouldExposeStack(process.env);
  const logger = options.logger ?? console;

  // eslint-disable-next-line no-unused-vars -- arity is the Express contract
  return (err, req, res, next) => {
    // Once headers are on the wire we cannot change the status; the docs are
    // explicit that this must be delegated to the default handler, which
    // closes the connection.
    if (res.headersSent) return next(err);

    const status = normalizeStatus(err);
    if (status >= 500) {
      logger.error(`[${req.method} ${req.originalUrl}]`, err);
    }

    const body = {
      error: err?.code ?? codeForStatus(status),
      message:
        status >= 500 && !exposeStack
          ? "Internal server error"
          : (err?.message ?? "Unknown error"),
    };
    if (err?.details) body.details = err.details;
    if (exposeStack && status >= 500 && err?.stack) body.stack = err.stack.split("\n");

    res.status(status).json(body);
  };
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
function shouldExposeStack(env) {
  return env.NODE_ENV === "development" || env.EXPOSE_STACK === "true";
}

/**
 * Coerce whatever was thrown into a valid HTTP status.
 *
 * Express 5 validates `res.status()` and only accepts an integer in [100,
 * 999], throwing otherwise, so an error carrying `status: "500"` or
 * `status: undefined` would itself crash the error handler.
 *
 * @param {unknown} err
 * @returns {number}
 */
function normalizeStatus(err) {
  const raw = err?.status ?? err?.statusCode;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 400 || parsed > 599) return 500;
  return parsed;
}

/** @param {number} status */
function codeForStatus(status) {
  if (status === 400) return "bad_request";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 413) return "payload_too_large";
  if (status === 429) return "too_many_requests";
  if (status === 503) return "service_unavailable";
  return status >= 500 ? "internal_error" : "request_error";
}

module.exports = {
  HttpError,
  notFound,
  errorHandler,
  shouldExposeStack,
  normalizeStatus,
  codeForStatus,
};
