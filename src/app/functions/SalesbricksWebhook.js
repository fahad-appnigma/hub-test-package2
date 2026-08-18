'use strict';

/**
 * Salesbricks -> HubSpot webhook receiver (hub-package-2).
 *
 * This file is deliberately self-contained. HubSpot's 2026.03 serverless
 * runtime ships only the file named by `config.entrypoint`, renaming it to
 * `/var/task/file.js`; sibling and nested modules are not deployed alongside
 * it, so a `require('./signature')` resolves at build time but throws
 * MODULE_NOT_FOUND at runtime. Everything the function needs therefore lives
 * here, split into labelled sections.
 *
 * The internals are exported next to `main` so the test suite can exercise
 * each section directly; HubSpot only ever invokes `exports.main`.
 */

const crypto = require('crypto');

// --------------------------------------------------------------------------
// Structured logging
// --------------------------------------------------------------------------

/**
 * Structured logging helper.
 *
 * Serverless logs are retrieved with `hs project logs`. Every line is emitted as
 * a single JSON object so that log aggregation stays parseable, and so that a
 * failed delivery can be replayed from the recorded payload.
 *
 * Nothing that could contain a credential is ever logged: the HMAC signature
 * header and the injected secrets are redacted at the boundary.
 */

const REDACTED = '[redacted]';
const SENSITIVE_HEADERS = new Set([
  'x-salesbricks-key',
  'authorization',
  'cookie',
  'x-api-key',
]);

function redactHeaders(headers) {
  const safe = {};
  for (const [key, value] of Object.entries(headers || {})) {
    safe[key] = SENSITIVE_HEADERS.has(String(key).toLowerCase()) ? REDACTED : value;
  }
  return safe;
}

function emit(level, message, details) {
  const line = { level, message, ...details };
  const serialized = safeStringify(line);
  if (level === 'error') {
    console.error(serialized);
  } else if (level === 'warn') {
    console.warn(serialized);
  } else {
    console.log(serialized);
  }
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch (err) {
    return JSON.stringify({ level: 'error', message: 'log_serialization_failed', error: String(err) });
  }
}

const logger = { REDACTED, redactHeaders, info: (m, d) => emit('info', m, d), warn: (m, d) => emit('warn', m, d), error: (m, d) => emit('error', m, d) };

// --------------------------------------------------------------------------
// HTTP transport with bounded retry
// --------------------------------------------------------------------------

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

const http = { DEFAULT_MAX_RETRIES, DEFAULT_INITIAL_DELAY_MS, DEFAULT_MAX_TOTAL_DELAY_MS, RETRYABLE_STATUSES, request, sleep };

// --------------------------------------------------------------------------
// Salesbricks -> HubSpot field and enumeration mapping
// --------------------------------------------------------------------------

/**
 * Salesbricks -> HubSpot field and enumeration mapping.
 *
 * Every HubSpot property written by this app is listed here, so the set of
 * custom properties a customer has to create before go-live can be read off a
 * single file (see README "Required HubSpot properties").
 */

/**
 * Salesbricks reports monetary amounts in the order's currency major unit.
 * If a portal's Salesbricks account emits minor units (cents) instead, set this
 * to 100. Kept as a constant rather than a secret so that a change is reviewed
 * and deployed rather than silently altering historical figures.
 */
const AMOUNT_DIVISOR = 1;

const DEAL_PROPERTIES = {
  ORDER_ID: 'salesbricks_order_id',
  ORDER_STAGE: 'salesbricks_order_stage',
  ORDER_TYPE: 'salesbricks_order_type',
  ARR: 'salesbricks_arr',
  CONTRACT_VALUE: 'salesbricks_contract_value',
  BILLING_SCHEDULE: 'salesbricks_billing_schedule',
  STARTS_AT: 'salesbricks_starts_at',
  ENDS_AT: 'salesbricks_ends_at',
  CLOSED_AT: 'salesbricks_closed_at',
  AUTO_RENEWS: 'salesbricks_auto_renews',
  PAYMENT_TERMS: 'salesbricks_payment_terms',
  INVOICE_STATUS: 'salesbricks_invoice_status',
  INVOICE_PAID_AT: 'salesbricks_invoice_paid_at',
  INVOICE_DUE_AT: 'salesbricks_invoice_due_at',
  AMOUNT: 'amount',
};

const COMPANY_PROPERTIES = {
  CUSTOMER_ID: 'salesbricks_customer_id',
  CUSTOMER_STATUS: 'salesbricks_customer_status',
  CUSTOMER_SINCE_DATE: 'salesbricks_customer_since_date',
  NEXT_RENEWAL_DATE: 'salesbricks_next_renewal_date',
  TOTAL_ARR: 'salesbricks_total_arr',
  TOTAL_COMMITTED_SPEND: 'salesbricks_total_committed_spend',
  TOTAL_EXPECTED_RENEWAL: 'salesbricks_total_expected_renewal',
  BILLING_FREQUENCY: 'salesbricks_billing_frequency',
  TERMINATION_DATE: 'salesbricks_termination_date',
};

/**
 * Normalise an enum-ish value to the lower_snake_case form used for HubSpot
 * single-select internal option values. `CLOSED LOST` / `Closed-Lost` /
 * `closedLost` all collapse to `closed_lost`.
 */
function normalizeEnum(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s\-.]+/g, '_')
    .replace(/_{2,}/g, '_')
    .toLowerCase();
}

/**
 * Map a normalised value onto a known option set. Unknown values are passed
 * through normalised rather than dropped: a HubSpot single-select rejects an
 * unmapped option with a 400 that names the property, which is a far more
 * useful signal than silently writing nothing.
 */
function toOption(value, allowed) {
  const normalized = normalizeEnum(value);
  if (normalized === null) return null;
  if (allowed && allowed.has(normalized)) return normalized;
  return normalized;
}

const ORDER_STAGES = new Set(['building', 'sent', 'closed', 'closed_lost']);
const BILLING_SCHEDULES = new Set([
  'monthly',
  'quarterly',
  'semi_annually',
  'annually',
  'all_upfront',
]);
const CUSTOMER_STATUSES = new Set(['active', 'terminating', 'terminated']);

/** Invoice event type -> `salesbricks_invoice_status` option value. */
const INVOICE_STATUS_BY_EVENT = {
  'invoice.start': 'started',
  'invoice.past.due': 'past_due',
  'invoice.payment.succeeded': 'paid',
  'invoice.payment.failed': 'failed',
};

/**
 * HubSpot `date` properties are midnight-UTC dates, and the v3 API accepts the
 * `YYYY-MM-DD` form. Salesbricks sends full ISO-8601 timestamps, so the time
 * component is truncated in UTC.
 */
function toHubSpotDate(value) {
  if (value === null || value === undefined || value === '') return null;

  if (typeof value === 'number') {
    const fromEpoch = new Date(value < 1e12 ? value * 1000 : value);
    return Number.isNaN(fromEpoch.getTime()) ? null : fromEpoch.toISOString().slice(0, 10);
  }

  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;

  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

/** Coerce to a HubSpot number property value, applying AMOUNT_DIVISOR. */
function toAmount(value) {
  const numeric = toNumber(value);
  if (numeric === null) return null;
  return AMOUNT_DIVISOR === 1 ? numeric : numeric / AMOUNT_DIVISOR;
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const cleaned = String(value).replace(/[^0-9.\-]/g, '');
  if (cleaned === '' || cleaned === '-' || cleaned === '.') return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

/** `salesbricks_auto_renews` is a Yes/No single-select, not a checkbox. */
function toYesNo(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  const normalized = String(value).trim().toLowerCase();
  if (['true', 'yes', 'y', '1', 'auto_renew', 'auto-renew'].includes(normalized)) return 'Yes';
  if (['false', 'no', 'n', '0', 'none'].includes(normalized)) return 'No';
  return null;
}

/**
 * Auto-renew is not a single documented field on the Salesbricks order; it is
 * derived from whichever of the known flags is present.
 */
function deriveAutoRenews(order) {
  if (!order) return null;
  const candidates = [
    order.auto_renews,
    order.auto_renew,
    order.is_auto_renew,
    order.autoRenews,
    order.autoRenew,
    order.renewal && order.renewal.auto_renew,
  ];
  for (const candidate of candidates) {
    const mapped = toYesNo(candidate);
    if (mapped !== null) return mapped;
  }
  return null;
}

/** Payment terms arrive either as a flat string or nested under an object. */
function derivePaymentTerms(order) {
  if (!order) return null;
  const candidates = [
    order.payment_terms_text,
    order.paymentTermsText,
    order.payment_terms && order.payment_terms.text,
    typeof order.payment_terms === 'string' ? order.payment_terms : null,
    order.paymentTerms && order.paymentTerms.text,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

/** Drop null/undefined so a PATCH never clears a property it has no value for. */
function pruneEmpty(properties) {
  const result = {};
  for (const [key, value] of Object.entries(properties)) {
    if (value !== null && value !== undefined && value !== '') result[key] = value;
  }
  return result;
}

// --------------------------------------------------------------------------
// Webhook payload verification (HMAC-SHA512)
// --------------------------------------------------------------------------

/**
 * Salesbricks webhook payload verification.
 *
 * Salesbricks signs every webhook body with HMAC-SHA512 keyed on the account's
 * API token and sends `base64(HMAC-SHA512(api_token, raw_body))` in the
 * `X-SALESBRICKS-KEY` header. This is the only verification mechanism the
 * platform exposes, so it is the only one implemented here.
 */

const SIGNATURE_HEADER = 'x-salesbricks-key';

/**
 * Header lookup that ignores case, because the casing HubSpot hands to a
 * serverless function is not contractual.
 */
function getHeader(headers, name) {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === wanted) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

/**
 * Recover the bytes Salesbricks actually signed.
 *
 * The signature covers the raw request body, so it has to be verified before
 * the body is parsed. HubSpot's 2026.03 endpoint-function `context` documents
 * `body` as an already-parsed Object, so the raw bytes are only guaranteed to
 * be recoverable when the runtime hands us a string or Buffer. When it hands us
 * an object we fall back to re-serializing, and flag the result as inexact --
 * see `exact` on the return value and README "Known platform gaps".
 */
function extractRawBody(context) {
  if (!context) return { raw: '', exact: false };

  if (typeof context.rawBody === 'string') return { raw: context.rawBody, exact: true };
  if (Buffer.isBuffer(context.rawBody)) return { raw: context.rawBody.toString('utf8'), exact: true };
  if (typeof context.body === 'string') return { raw: context.body, exact: true };
  if (Buffer.isBuffer(context.body)) return { raw: context.body.toString('utf8'), exact: true };

  if (context.body && typeof context.body === 'object') {
    return { raw: JSON.stringify(context.body), exact: false };
  }
  return { raw: '', exact: false };
}

/** base64(HMAC-SHA512(apiToken, rawBody)) */
function computeSignature(apiToken, rawBody) {
  return crypto.createHmac('sha512', apiToken).update(rawBody, 'utf8').digest('base64');
}

/**
 * Constant-time string comparison.
 *
 * `crypto.timingSafeEqual` throws on length mismatch, and branching on length
 * would leak it. Both sides are first hashed under a per-call random key, which
 * yields two equal-length digests that can be compared in constant time and
 * collide only if the inputs match.
 */
function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const key = crypto.randomBytes(32);
  const left = crypto.createHmac('sha256', key).update(a, 'utf8').digest();
  const right = crypto.createHmac('sha256', key).update(b, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

/**
 * Verify an inbound request.
 *
 * @returns {{valid: boolean, reason?: string, raw: string, exact: boolean}}
 */
function verifyRequest(context, apiToken) {
  const { raw, exact } = extractRawBody(context);
  const provided = getHeader(context && context.headers, SIGNATURE_HEADER);

  if (!apiToken) {
    return { valid: false, reason: 'missing_api_token_secret', raw, exact };
  }
  if (!provided) {
    return { valid: false, reason: 'missing_signature_header', raw, exact };
  }

  const expected = computeSignature(apiToken, raw);
  if (!constantTimeEquals(expected, String(provided))) {
    return { valid: false, reason: 'signature_mismatch', raw, exact };
  }
  return { valid: true, raw, exact };
}

const signature = { SIGNATURE_HEADER, getHeader, extractRawBody, computeSignature, constantTimeEquals, verifyRequest };

// --------------------------------------------------------------------------
// Webhook envelope parsing
// --------------------------------------------------------------------------

/**
 * Salesbricks webhook envelope parsing.
 *
 * Salesbricks documents the fields carried by each event but not a single
 * canonical envelope shape, so the extractors below accept the common
 * variations (top-level object, `data.*`, `payload.*`) and fall back to
 * treating the body itself as the object when the event type implies it.
 */

const ORDER_EVENTS = new Set([
  'order.stage.change',
  'order.complete',
  'order.closed.lost',
  'order.closed.delete',
  'order.end',
  'order.new-ramping-period',
  'order.terminated',
]);

const INVOICE_EVENTS = new Set([
  'invoice.start',
  'invoice.past.due',
  'invoice.payment.succeeded',
  'invoice.payment.failed',
]);

const SUBSCRIPTION_EVENTS = new Set(['subscription.inactive']);

function firstObject(...candidates) {
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) return candidate;
  }
  return null;
}

function firstString(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    if (typeof candidate === 'number') return String(candidate);
  }
  return null;
}

function getEventType(body) {
  if (!body || typeof body !== 'object') return null;
  return firstString(body.event_type, body.eventType, body.event, body.type);
}

function getEventId(body, headers) {
  const fromBody = body && typeof body === 'object'
    ? firstString(body.event_id, body.eventId, body.id, body.delivery_id, body.deliveryId)
    : null;
  if (fromBody) return fromBody;
  if (!headers) return null;
  for (const [key, value] of Object.entries(headers)) {
    const lower = String(key).toLowerCase();
    if (lower === 'x-salesbricks-event-id' || lower === 'x-request-id' || lower === 'x-idempotency-key') {
      return Array.isArray(value) ? value[0] : String(value);
    }
  }
  return null;
}

function getOrder(body) {
  if (!body || typeof body !== 'object') return null;
  const nested = firstObject(
    body.order,
    body.data && body.data.order,
    body.payload && body.payload.order,
    body.data,
    body.payload,
  );
  if (nested && (nested.id || nested.crm_opportunity_id || nested.stage)) return nested;
  // Some deliveries put the order fields directly on the envelope.
  if (body.crm_opportunity_id || body.stage || body.agreement_number) return body;
  return nested;
}

function getInvoice(body) {
  if (!body || typeof body !== 'object') return null;
  const nested = firstObject(
    body.invoice,
    body.data && body.data.invoice,
    body.payload && body.payload.invoice,
    body.data,
    body.payload,
  );
  if (nested && (nested.id || nested.invoice_number || nested.order)) return nested;
  if (body.invoice_number || body.due_at || body.paid_at) return body;
  return nested;
}

/**
 * Resolve the Salesbricks customer id for an event. `subscription.inactive`
 * carries the subscription, whose customer/buyer is the record to enrich.
 */
function getCustomerId(body) {
  if (!body || typeof body !== 'object') return null;
  const subscription = firstObject(
    body.subscription,
    body.data && body.data.subscription,
    body.payload && body.payload.subscription,
  );
  const order = getOrder(body);
  const customer = firstObject(
    body.customer,
    body.buyer,
    subscription && subscription.customer,
    subscription && subscription.buyer,
    order && order.buyer,
    order && order.customer,
    body.data && body.data.customer,
  );

  return firstString(
    customer && customer.id,
    subscription && subscription.customer_id,
    subscription && subscription.buyer_id,
    body.customer_id,
    body.buyer_id,
    order && order.buyer_id,
  );
}

/** The HubSpot deal id Salesbricks stamped on the order. */
function getDealIdFromOrder(order) {
  if (!order) return null;
  return firstString(order.crm_opportunity_id, order.crmOpportunityId);
}

function getDealIdFromInvoice(invoice) {
  if (!invoice) return null;
  const order = firstObject(invoice.order, invoice.invoice_order);
  return firstString(
    order && order.crm_opportunity_id,
    order && order.crmOpportunityId,
    invoice.crm_opportunity_id,
  );
}

function getUpdatedAt(record) {
  if (!record || typeof record !== 'object') return null;
  return firstString(record.updated_at, record.updatedAt, record.modified_at, record.modifiedAt);
}

function classify(eventType) {
  if (!eventType) return 'unknown';
  if (ORDER_EVENTS.has(eventType)) return 'order';
  if (INVOICE_EVENTS.has(eventType)) return 'invoice';
  if (SUBSCRIPTION_EVENTS.has(eventType)) return 'subscription';
  return 'unsupported';
}

const payload = { ORDER_EVENTS, INVOICE_EVENTS, SUBSCRIPTION_EVENTS, classify, getEventType, getEventId, getOrder, getInvoice, getCustomerId, getDealIdFromOrder, getDealIdFromInvoice, getUpdatedAt };

// --------------------------------------------------------------------------
// Duplicate and out-of-order delivery suppression
// --------------------------------------------------------------------------

/**
 * Duplicate-delivery suppression.
 *
 * Salesbricks retries deliveries, so the same event can arrive more than once.
 * Two independent guards are applied:
 *
 *  1. An event-key cache -- the Salesbricks event id, or a composite of event
 *     type + object id + `updated_at` when no event id is present.
 *  2. A monotonic `updated_at` guard per object, so a delayed redelivery cannot
 *     overwrite newer state with older state.
 *
 * The cache lives in the warm container and does not survive a cold start, so
 * it reduces duplicate work rather than guaranteeing exactly-once. That is
 * sufficient because every write this app performs is a PATCH of absolute
 * values: replaying an event produces the same record state, never a drift.
 */

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 500;

class IdempotencyStore {
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now || (() => Date.now());
    this.seenEvents = new Map();
    this.latestUpdatedAt = new Map();
  }

  prune() {
    const cutoff = this.now() - this.ttlMs;
    for (const [key, seenAt] of this.seenEvents) {
      if (seenAt < cutoff) this.seenEvents.delete(key);
    }
    // Map preserves insertion order, so the oldest keys are dropped first.
    while (this.seenEvents.size > this.maxEntries) {
      const oldest = this.seenEvents.keys().next().value;
      this.seenEvents.delete(oldest);
    }
  }

  /**
   * Record an event key and report whether it had already been seen.
   * @returns {boolean} true when this is a duplicate delivery
   */
  checkAndRecord(eventKey) {
    if (!eventKey) return false;
    this.prune();
    if (this.seenEvents.has(eventKey)) return true;
    this.seenEvents.set(eventKey, this.now());
    // Prune again so the bound holds after the insert, not just before it.
    this.prune();
    return false;
  }

  /**
   * Report whether `updatedAt` is older than the newest value already applied
   * to `objectKey`, and record it when it is not.
   * @returns {boolean} true when the payload is stale and should be skipped
   */
  isStale(objectKey, updatedAt) {
    if (!objectKey || !updatedAt) return false;
    const incoming = Date.parse(updatedAt);
    if (Number.isNaN(incoming)) return false;

    const previous = this.latestUpdatedAt.get(objectKey);
    if (previous !== undefined && incoming < previous) return true;

    this.latestUpdatedAt.set(objectKey, incoming);
    while (this.latestUpdatedAt.size > this.maxEntries) {
      const oldest = this.latestUpdatedAt.keys().next().value;
      this.latestUpdatedAt.delete(oldest);
    }
    return false;
  }

  reset() {
    this.seenEvents.clear();
    this.latestUpdatedAt.clear();
  }
}

/** Build the dedupe key for an event, preferring the Salesbricks event id. */
function buildEventKey({ eventId, eventType, objectId, updatedAt }) {
  if (eventId) return `event:${eventId}`;
  if (!eventType || !objectId) return null;
  return `composite:${eventType}:${objectId}:${updatedAt || ''}`;
}

const sharedStore = new IdempotencyStore();

// --------------------------------------------------------------------------
// Salesbricks GraphQL client
// --------------------------------------------------------------------------

/**
 * Salesbricks GraphQL client.
 *
 * Customer-level fields are not carried on the order or subscription webhook
 * payloads, so the company sync reads them back from the public GraphQL API.
 * Auth reuses the same API token that keys the webhook HMAC.
 */

const GRAPHQL_URL = 'https://api.salesbricks.com/api/v1/graphql';

/**
 * Field selection mirrors the Company mapping table. The Salesbricks schema is
 * introspectable; if a field name differs the API returns a
 * `Cannot query field ...` error, which is surfaced verbatim in the logs rather
 * than swallowed. See README "Known platform gaps".
 */
const CUSTOMER_QUERY = `query SalesbricksCustomer($id: ID!) {
  customer(id: $id) {
    id
    status
    customer_since_date
    next_renewal_date
    total_arr
    total_committed_current_spend
    total_expected_renewal_spend
    billing_frequency
    termination_date
  }
}`;

function apiToken() {
  return process.env.SALESBRICKS_API_TOKEN || null;
}

/**
 * Fetch a customer by its Salesbricks id (the `buyer.id` on an order).
 *
 * @returns {{ok: boolean, customer: object|null, error?: string}}
 */
async function fetchCustomer(customerId, config = {}) {
  if (!apiToken()) {
    return { ok: false, customer: null, error: 'missing_salesbricks_api_token' };
  }
  if (!customerId) {
    return { ok: false, customer: null, error: 'missing_customer_id' };
  }

  const result = await http.request(
    GRAPHQL_URL,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SALESBRICKS-KEY': apiToken(),
      },
      body: JSON.stringify({ query: CUSTOMER_QUERY, variables: { id: String(customerId) } }),
    },
    config,
  );

  if (!result.ok) {
    logger.error('salesbricks_graphql_request_failed', {
      customerId,
      status: result.status,
      error: result.error,
      response: result.body,
    });
    return { ok: false, customer: null, error: result.error || `status_${result.status}` };
  }

  // GraphQL reports schema and resolver problems in a 200 response body.
  const errors = result.body && result.body.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    logger.error('salesbricks_graphql_returned_errors', {
      customerId,
      errors: errors.map((e) => e && e.message),
    });
    return { ok: false, customer: null, error: 'graphql_errors' };
  }

  const customer = result.body && result.body.data && result.body.data.customer;
  if (!customer) {
    logger.warn('salesbricks_customer_not_found', { customerId });
    return { ok: true, customer: null };
  }
  return { ok: true, customer };
}

const salesbricks = { GRAPHQL_URL, CUSTOMER_QUERY, apiToken, fetchCustomer };

// --------------------------------------------------------------------------
// HubSpot CRM v3 client
// --------------------------------------------------------------------------

/**
 * Thin HubSpot CRM v3 client.
 *
 * Only the three calls this app needs are implemented: patch a deal, patch a
 * company, and find a company by its Salesbricks customer id.
 */

const BASE_URL = 'https://api.hubapi.com';

/**
 * The private app access token is injected as a secret. `PRIVATE_APP_ACCESS_TOKEN`
 * is the reserved name HubSpot populates automatically for app functions; the
 * explicit `HUBSPOT_PRIVATE_APP_TOKEN` secret takes precedence so a portal can
 * override it without waiting on the reserved value.
 */
function accessToken() {
  return process.env.HUBSPOT_PRIVATE_APP_TOKEN || process.env.PRIVATE_APP_ACCESS_TOKEN || null;
}

function authHeaders() {
  return {
    Authorization: `Bearer ${accessToken()}`,
    'Content-Type': 'application/json',
  };
}

async function patchObject(objectType, objectId, properties, config = {}) {
  if (!accessToken()) {
    return { ok: false, status: null, body: null, error: 'missing_hubspot_access_token' };
  }
  if (!objectId) {
    return { ok: false, status: null, body: null, error: 'missing_object_id' };
  }
  if (!properties || Object.keys(properties).length === 0) {
    return { ok: true, status: 204, body: null, skipped: 'no_properties_to_write' };
  }

  const url = `${BASE_URL}/crm/v3/objects/${objectType}/${encodeURIComponent(objectId)}`;
  const result = await http.request(
    url,
    { method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ properties }) },
    config,
  );

  if (!result.ok) {
    logger.error('hubspot_write_failed', {
      objectType,
      objectId,
      status: result.status,
      attempts: result.attempts,
      error: result.error,
      response: result.body,
      properties: Object.keys(properties),
    });
  } else {
    logger.info('hubspot_write_succeeded', {
      objectType,
      objectId,
      properties: Object.keys(properties),
      attempts: result.attempts,
    });
  }
  return result;
}

function updateDeal(dealId, properties, config = {}) {
  return patchObject('deals', dealId, properties, config);
}

function updateCompany(companyId, properties, config = {}) {
  return patchObject('companies', companyId, properties, config);
}

/**
 * Locate the HubSpot company carrying a given Salesbricks customer id.
 *
 * The Salesbricks native integration stamps `salesbricks_customer_id` on the
 * company; this app never creates companies, so a miss is a legitimate
 * "nothing to sync" outcome rather than an error.
 */
async function findCompanyByCustomerId(customerId, config = {}) {
  if (!accessToken()) {
    return { ok: false, companyId: null, error: 'missing_hubspot_access_token' };
  }
  if (!customerId) {
    return { ok: false, companyId: null, error: 'missing_customer_id' };
  }

  const payload = {
    filterGroups: [
      {
        filters: [
          {
            propertyName: COMPANY_PROPERTIES.CUSTOMER_ID,
            operator: 'EQ',
            value: String(customerId),
          },
        ],
      },
    ],
    properties: [COMPANY_PROPERTIES.CUSTOMER_ID],
    limit: 1,
  };

  const result = await http.request(
    `${BASE_URL}/crm/v3/objects/companies/search`,
    { method: 'POST', headers: authHeaders(), body: JSON.stringify(payload) },
    config,
  );

  if (!result.ok) {
    logger.error('hubspot_company_search_failed', {
      customerId,
      status: result.status,
      error: result.error,
      response: result.body,
    });
    return { ok: false, companyId: null, error: result.error || `status_${result.status}` };
  }

  const results = (result.body && result.body.results) || [];
  if (results.length === 0) {
    logger.warn('hubspot_company_not_found', { customerId });
    return { ok: true, companyId: null };
  }
  return { ok: true, companyId: results[0].id };
}

const hubspot = { BASE_URL, accessToken, updateDeal, updateCompany, findCompanyByCustomerId };

// --------------------------------------------------------------------------
// Event handlers
// --------------------------------------------------------------------------

/**
 * Event handlers: one per event family, each returning a small result object
 * the router can log. Handlers never throw for business-level misses (deal not
 * linked, company not found); those are reported as skips.
 */

/**
 * Build the HubSpot deal property bag for a Salesbricks order.
 *
 * `amount` -- the standard HubSpot deal amount -- is only written on
 * `order.complete`, so that a deal's forecast value is not overwritten while an
 * order is still being negotiated.
 */
function buildDealProperties(order, eventType) {
  const contractValue = toAmount(order.grand_total);

  const properties = {
    [DEAL_PROPERTIES.ORDER_ID]: order.id ? String(order.id) : null,
    [DEAL_PROPERTIES.ORDER_STAGE]: toOption(order.stage, ORDER_STAGES),
    [DEAL_PROPERTIES.ORDER_TYPE]: toOption(order.order_type),
    [DEAL_PROPERTIES.ARR]: toAmount(order.arr),
    [DEAL_PROPERTIES.CONTRACT_VALUE]: contractValue,
    [DEAL_PROPERTIES.BILLING_SCHEDULE]: toOption(order.billing_schedule, BILLING_SCHEDULES),
    [DEAL_PROPERTIES.STARTS_AT]: toHubSpotDate(order.starts_at),
    [DEAL_PROPERTIES.ENDS_AT]: toHubSpotDate(order.ends_at),
    [DEAL_PROPERTIES.CLOSED_AT]: toHubSpotDate(order.closed_at),
    [DEAL_PROPERTIES.AUTO_RENEWS]: deriveAutoRenews(order),
    [DEAL_PROPERTIES.PAYMENT_TERMS]: derivePaymentTerms(order),
  };

  if (eventType === 'order.complete' && contractValue !== null) {
    properties[DEAL_PROPERTIES.AMOUNT] = contractValue;
  }

  return pruneEmpty(properties);
}

/** Order events -> deal update. */
async function handleOrderEvent(body, eventType, config = {}) {
  const order = payload.getOrder(body);
  if (!order) {
    return { status: 'skipped', reason: 'no_order_in_payload' };
  }

  const dealId = payload.getDealIdFromOrder(order);
  if (!dealId) {
    // Salesbricks stamps crm_opportunity_id once the deal is linked. Until then
    // there is nothing to sync -- this app never creates deals.
    logger.warn('order_missing_crm_opportunity_id', { eventType, orderId: order.id });
    return { status: 'skipped', reason: 'order_not_linked_to_deal', orderId: order.id || null };
  }

  const properties = buildDealProperties(order, eventType);
  if (Object.keys(properties).length === 0) {
    return { status: 'skipped', reason: 'no_mappable_fields', dealId };
  }

  const result = await hubspot.updateDeal(dealId, properties, config);
  return {
    status: result.ok ? 'updated' : 'failed',
    dealId,
    orderId: order.id || null,
    httpStatus: result.status,
    error: result.error,
    properties: Object.keys(properties),
  };
}

/**
 * Build the invoice-status property bag.
 *
 * The status is derived from the event type, which is authoritative. The
 * payments array is only consulted to recover a paid timestamp when the invoice
 * itself does not carry one.
 */
function buildInvoiceProperties(invoice, eventType) {
  const status = INVOICE_STATUS_BY_EVENT[eventType] || null;
  const paidAt = invoice.paid_at || latestPaymentTimestamp(invoice);

  return pruneEmpty({
    [DEAL_PROPERTIES.INVOICE_STATUS]: status,
    [DEAL_PROPERTIES.INVOICE_PAID_AT]: toHubSpotDate(paidAt),
    [DEAL_PROPERTIES.INVOICE_DUE_AT]: toHubSpotDate(invoice.due_at),
  });
}

function latestPaymentTimestamp(invoice) {
  const payments = Array.isArray(invoice.payments) ? invoice.payments : [];
  const succeeded = payments.filter(
    (p) => p && String(p.status).toUpperCase() === 'SUCCEEDED',
  );
  if (succeeded.length === 0) return null;
  const timestamps = succeeded
    .map((p) => p.paid_at || p.succeeded_at || p.created_at)
    .filter(Boolean);
  if (timestamps.length === 0) return null;
  return timestamps.sort().at(-1);
}

/** Invoice events -> deal invoice-status update. */
async function handleInvoiceEvent(body, eventType, config = {}) {
  const invoice = payload.getInvoice(body);
  if (!invoice) {
    return { status: 'skipped', reason: 'no_invoice_in_payload' };
  }

  const dealId = payload.getDealIdFromInvoice(invoice);
  if (!dealId) {
    logger.warn('invoice_missing_crm_opportunity_id', { eventType, invoiceId: invoice.id });
    return { status: 'skipped', reason: 'invoice_not_linked_to_deal', invoiceId: invoice.id || null };
  }

  const properties = buildInvoiceProperties(invoice, eventType);
  if (Object.keys(properties).length === 0) {
    return { status: 'skipped', reason: 'no_mappable_fields', dealId };
  }

  const result = await hubspot.updateDeal(dealId, properties, config);
  return {
    status: result.ok ? 'updated' : 'failed',
    dealId,
    invoiceId: invoice.id || null,
    httpStatus: result.status,
    error: result.error,
    properties: Object.keys(properties),
  };
}

/** Salesbricks customer record -> HubSpot company property bag. */
function buildCompanyProperties(customer) {
  return pruneEmpty({
    [COMPANY_PROPERTIES.CUSTOMER_STATUS]: toOption(customer.status, CUSTOMER_STATUSES),
    [COMPANY_PROPERTIES.CUSTOMER_SINCE_DATE]: toHubSpotDate(customer.customer_since_date),
    [COMPANY_PROPERTIES.NEXT_RENEWAL_DATE]: toHubSpotDate(customer.next_renewal_date),
    [COMPANY_PROPERTIES.TOTAL_ARR]: toAmount(customer.total_arr),
    [COMPANY_PROPERTIES.TOTAL_COMMITTED_SPEND]: toAmount(customer.total_committed_current_spend),
    [COMPANY_PROPERTIES.TOTAL_EXPECTED_RENEWAL]: toAmount(customer.total_expected_renewal_spend),
    [COMPANY_PROPERTIES.BILLING_FREQUENCY]: toOption(customer.billing_frequency, BILLING_SCHEDULES),
    [COMPANY_PROPERTIES.TERMINATION_DATE]: toHubSpotDate(customer.termination_date),
  });
}

/**
 * `subscription.inactive` -> company subscription-health update.
 *
 * Customer-level fields are absent from the webhook payload, so they are read
 * back from the Salesbricks GraphQL API before the company is patched.
 */
async function handleSubscriptionEvent(body, eventType, config = {}) {
  const customerId = payload.getCustomerId(body);
  if (!customerId) {
    return { status: 'skipped', reason: 'no_customer_id_in_payload' };
  }

  const fetched = await salesbricks.fetchCustomer(customerId, config);
  if (!fetched.ok) {
    return { status: 'failed', reason: 'salesbricks_fetch_failed', customerId, error: fetched.error };
  }
  if (!fetched.customer) {
    return { status: 'skipped', reason: 'customer_not_found_in_salesbricks', customerId };
  }

  const lookup = await hubspot.findCompanyByCustomerId(customerId, config);
  if (!lookup.ok) {
    return { status: 'failed', reason: 'company_lookup_failed', customerId, error: lookup.error };
  }
  if (!lookup.companyId) {
    // This app never creates companies; the native Salesbricks integration owns
    // company creation and stamps salesbricks_customer_id.
    return { status: 'skipped', reason: 'company_not_linked', customerId };
  }

  const properties = buildCompanyProperties(fetched.customer);
  if (Object.keys(properties).length === 0) {
    return { status: 'skipped', reason: 'no_mappable_fields', companyId: lookup.companyId };
  }

  const result = await hubspot.updateCompany(lookup.companyId, properties, config);
  return {
    status: result.ok ? 'updated' : 'failed',
    companyId: lookup.companyId,
    customerId,
    httpStatus: result.status,
    error: result.error,
    properties: Object.keys(properties),
  };
}

// --------------------------------------------------------------------------
// Request handling
// --------------------------------------------------------------------------

/**
 * Salesbricks -> HubSpot webhook receiver.
 *
 * Single public endpoint for every Salesbricks event this app subscribes to.
 * The contract with Salesbricks is deliberately narrow:
 *
 *   - 400 when the HMAC-SHA512 payload signature does not verify; the body is
 *     discarded without being interpreted.
 *   - 200 for everything after a good signature, including downstream HubSpot
 *     failures, so that Salesbricks does not retry an event that a redelivery
 *     cannot fix. Failures are logged with the payload for replay.
 */

const ROUTES = {
  order: handleOrderEvent,
  invoice: handleInvoiceEvent,
  subscription: handleSubscriptionEvent,
};

function response(statusCode, body) {
  return { statusCode, body };
}

/**
 * Resolve the object whose `updated_at` gates the stale-write check, and the
 * id used to scope it.
 */
function idempotencyTargets(body, kind) {
  if (kind === 'order') {
    const order = payload.getOrder(body);
    return { objectKey: order && order.id ? `order:${order.id}` : null, record: order };
  }
  if (kind === 'invoice') {
    const invoice = payload.getInvoice(body);
    return { objectKey: invoice && invoice.id ? `invoice:${invoice.id}` : null, record: invoice };
  }
  const customerId = payload.getCustomerId(body);
  return { objectKey: customerId ? `customer:${customerId}` : null, record: body };
}

exports.main = async (context = {}) => {
  const method = String(context.method || 'POST').toUpperCase();
  if (method !== 'POST') {
    return response(405, { error: 'method_not_allowed' });
  }

  // 1. Verify the payload signature before anything else looks at the body.
  const verification = signature.verifyRequest(context, process.env.SALESBRICKS_API_TOKEN);
  if (!verification.valid) {
    logger.warn('webhook_rejected', {
      reason: verification.reason,
      headers: logger.redactHeaders(context.headers),
    });
    return response(400, { error: 'invalid_signature' });
  }
  if (!verification.exact) {
    // The runtime handed us a parsed body, so the signature was checked against
    // a re-serialisation of it rather than the bytes Salesbricks signed.
    logger.warn('webhook_signature_verified_against_reserialized_body', {
      note: 'see README "Known platform gaps"',
    });
  }

  // 2. The body is trusted from here on.
  let body = context.body;
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    try {
      body = JSON.parse(verification.raw);
    } catch (err) {
      logger.warn('webhook_body_not_json', { error: String(err && err.message) });
      return response(200, { received: true, processed: false, reason: 'body_not_json' });
    }
  }

  const eventType = payload.getEventType(body);
  const kind = payload.classify(eventType);
  if (kind === 'unknown' || kind === 'unsupported') {
    logger.info('webhook_event_ignored', { eventType, kind });
    return response(200, { received: true, processed: false, reason: `event_${kind}` });
  }

  // 3. Suppress duplicate and out-of-order deliveries.
  const { objectKey, record } = idempotencyTargets(body, kind);
  const updatedAt = payload.getUpdatedAt(record);
  const eventKey = buildEventKey({
    eventId: payload.getEventId(body, context.headers),
    eventType,
    objectId: objectKey,
    updatedAt,
  });

  if (sharedStore.checkAndRecord(eventKey)) {
    logger.info('webhook_duplicate_skipped', { eventType, eventKey });
    return response(200, { received: true, processed: false, reason: 'duplicate_event' });
  }
  if (sharedStore.isStale(objectKey, updatedAt)) {
    logger.info('webhook_stale_skipped', { eventType, objectKey, updatedAt });
    return response(200, { received: true, processed: false, reason: 'stale_event' });
  }

  // 4. Route. A handler failure is logged and acknowledged, never rethrown:
  //    Salesbricks retrying will not fix a HubSpot-side error.
  try {
    const result = await ROUTES[kind](body, eventType, {});
    logger.info('webhook_processed', { eventType, kind, result });
    return response(200, { received: true, processed: result.status === 'updated', result });
  } catch (err) {
    logger.error('webhook_handler_threw', {
      eventType,
      kind,
      error: String((err && err.stack) || err),
      payload: body,
    });
    return response(200, { received: true, processed: false, reason: 'handler_error' });
  }
};

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------
// `main` is the HubSpot entrypoint. The rest is exported for the test suite.

module.exports.redactHeaders = redactHeaders;
module.exports.logger = logger;

module.exports.request = request;
module.exports.RETRYABLE_STATUSES = RETRYABLE_STATUSES;

module.exports.AMOUNT_DIVISOR = AMOUNT_DIVISOR;
module.exports.DEAL_PROPERTIES = DEAL_PROPERTIES;
module.exports.COMPANY_PROPERTIES = COMPANY_PROPERTIES;
module.exports.ORDER_STAGES = ORDER_STAGES;
module.exports.BILLING_SCHEDULES = BILLING_SCHEDULES;
module.exports.CUSTOMER_STATUSES = CUSTOMER_STATUSES;
module.exports.INVOICE_STATUS_BY_EVENT = INVOICE_STATUS_BY_EVENT;
module.exports.normalizeEnum = normalizeEnum;
module.exports.toOption = toOption;
module.exports.toHubSpotDate = toHubSpotDate;
module.exports.toAmount = toAmount;
module.exports.toNumber = toNumber;
module.exports.toYesNo = toYesNo;
module.exports.deriveAutoRenews = deriveAutoRenews;
module.exports.derivePaymentTerms = derivePaymentTerms;
module.exports.pruneEmpty = pruneEmpty;

module.exports.SIGNATURE_HEADER = SIGNATURE_HEADER;
module.exports.getHeader = getHeader;
module.exports.extractRawBody = extractRawBody;
module.exports.computeSignature = computeSignature;
module.exports.constantTimeEquals = constantTimeEquals;
module.exports.verifyRequest = verifyRequest;

module.exports.classify = classify;
module.exports.getEventType = getEventType;
module.exports.getEventId = getEventId;
module.exports.getOrder = getOrder;
module.exports.getInvoice = getInvoice;
module.exports.getCustomerId = getCustomerId;
module.exports.getDealIdFromOrder = getDealIdFromOrder;
module.exports.getDealIdFromInvoice = getDealIdFromInvoice;
module.exports.getUpdatedAt = getUpdatedAt;

module.exports.IdempotencyStore = IdempotencyStore;
module.exports.buildEventKey = buildEventKey;
module.exports.sharedStore = sharedStore;

module.exports.GRAPHQL_URL = GRAPHQL_URL;
module.exports.CUSTOMER_QUERY = CUSTOMER_QUERY;
module.exports.fetchCustomer = fetchCustomer;

module.exports.updateDeal = updateDeal;
module.exports.updateCompany = updateCompany;
module.exports.findCompanyByCustomerId = findCompanyByCustomerId;

module.exports.buildDealProperties = buildDealProperties;
module.exports.buildInvoiceProperties = buildInvoiceProperties;
module.exports.buildCompanyProperties = buildCompanyProperties;
module.exports.latestPaymentTimestamp = latestPaymentTimestamp;
module.exports.handleOrderEvent = handleOrderEvent;
module.exports.handleInvoiceEvent = handleInvoiceEvent;
module.exports.handleSubscriptionEvent = handleSubscriptionEvent;
