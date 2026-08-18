'use strict';

const hubspot = require('./hubspot');
const salesbricks = require('./salesbricks');
const logger = require('./logger');
const payload = require('./payload');
const {
  DEAL_PROPERTIES,
  COMPANY_PROPERTIES,
  ORDER_STAGES,
  BILLING_SCHEDULES,
  CUSTOMER_STATUSES,
  INVOICE_STATUS_BY_EVENT,
  toOption,
  toHubSpotDate,
  toAmount,
  deriveAutoRenews,
  derivePaymentTerms,
  pruneEmpty,
} = require('./mappings');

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

module.exports = {
  buildDealProperties,
  buildInvoiceProperties,
  buildCompanyProperties,
  latestPaymentTimestamp,
  handleOrderEvent,
  handleInvoiceEvent,
  handleSubscriptionEvent,
};
