'use strict';

const signature = require('./lib/signature');
const payload = require('./lib/payload');
const handlers = require('./lib/handlers');
const logger = require('./lib/logger');
const { sharedStore, buildEventKey } = require('./lib/idempotency');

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
  order: handlers.handleOrderEvent,
  invoice: handlers.handleInvoiceEvent,
  subscription: handlers.handleSubscriptionEvent,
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
