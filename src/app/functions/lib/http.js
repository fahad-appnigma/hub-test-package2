'use strict';

const logger = require('./logger');

/**
 * HTTP helper with bounded exponential backoff.
 *
 * Serverless functions are capped at 15 seconds of wall clock, so the retry
 * budget is bounded twice: by attempt count and by total time spent sleeping.
 * A slow retry that outlives the invocation is worse than a fast failure,
 * because Salesbricks has already been acknowledged.
 */

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_INITIAL_DELAY_MS = 1000;
const DEFAULT_MAX_TOTAL_DELAY_MS = 7000;

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Honour `Retry-After` when the server sends a sane value, else use backoff. */
function retryDelayMs(response, attempt, initialDelayMs) {
  const backoff = initialDelayMs * Math.pow(2, attempt);
  const header = response && response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('retry-after')
    : null;
  if (!header) return backoff;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return backoff;
  return Math.min(seconds * 1000, DEFAULT_MAX_TOTAL_DELAY_MS);
}

async function readBody(response) {
  try {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (err) {
      return text;
    }
  } catch (err) {
    return null;
  }
}

/**
 * Perform a request, retrying on 429 and transient 5xx.
 *
 * Always resolves. Callers decide what a failure means; nothing here throws,
 * because the caller's contract is to acknowledge Salesbricks regardless.
 *
 * @returns {{ok: boolean, status: number|null, body: any, attempts: number, error?: string}}
 */
async function request(url, options = {}, config = {}) {
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
  const initialDelayMs = config.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const maxTotalDelayMs = config.maxTotalDelayMs ?? DEFAULT_MAX_TOTAL_DELAY_MS;
  const fetchImpl = config.fetchImpl || globalThis.fetch;

  let spentDelayMs = 0;
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(url, options);
    } catch (err) {
      lastError = String((err && err.message) || err);
      const delay = Math.min(initialDelayMs * Math.pow(2, attempt), maxTotalDelayMs - spentDelayMs);
      if (attempt === maxRetries || delay <= 0) {
        return { ok: false, status: null, body: null, attempts: attempt + 1, error: lastError };
      }
      logger.warn('http_request_network_error', { url, attempt: attempt + 1, error: lastError });
      spentDelayMs += delay;
      await sleep(delay);
      continue;
    }

    if (response.ok) {
      return { ok: true, status: response.status, body: await readBody(response), attempts: attempt + 1 };
    }

    if (!RETRYABLE_STATUSES.has(response.status) || attempt === maxRetries) {
      return {
        ok: false,
        status: response.status,
        body: await readBody(response),
        attempts: attempt + 1,
      };
    }

    const delay = Math.min(retryDelayMs(response, attempt, initialDelayMs), maxTotalDelayMs - spentDelayMs);
    if (delay <= 0) {
      return {
        ok: false,
        status: response.status,
        body: await readBody(response),
        attempts: attempt + 1,
        error: 'retry_budget_exhausted',
      };
    }
    logger.warn('http_request_retrying', { url, status: response.status, attempt: attempt + 1, delayMs: delay });
    spentDelayMs += delay;
    await sleep(delay);
  }

  return { ok: false, status: null, body: null, attempts: maxRetries + 1, error: lastError };
}

module.exports = {
  DEFAULT_MAX_RETRIES,
  DEFAULT_INITIAL_DELAY_MS,
  DEFAULT_MAX_TOTAL_DELAY_MS,
  RETRYABLE_STATUSES,
  request,
  sleep,
};
