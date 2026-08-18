'use strict';

const crypto = require('crypto');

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

module.exports = {
  SIGNATURE_HEADER,
  getHeader,
  extractRawBody,
  computeSignature,
  constantTimeEquals,
  verifyRequest,
};
