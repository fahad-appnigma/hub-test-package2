'use strict';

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

module.exports = {
  ORDER_EVENTS,
  INVOICE_EVENTS,
  SUBSCRIPTION_EVENTS,
  classify,
  getEventType,
  getEventId,
  getOrder,
  getInvoice,
  getCustomerId,
  getDealIdFromOrder,
  getDealIdFromInvoice,
  getUpdatedAt,
};
