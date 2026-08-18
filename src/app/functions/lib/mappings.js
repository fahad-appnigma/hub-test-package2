'use strict';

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

module.exports = {
  AMOUNT_DIVISOR,
  DEAL_PROPERTIES,
  COMPANY_PROPERTIES,
  ORDER_STAGES,
  BILLING_SCHEDULES,
  CUSTOMER_STATUSES,
  INVOICE_STATUS_BY_EVENT,
  normalizeEnum,
  toOption,
  toHubSpotDate,
  toAmount,
  toNumber,
  toYesNo,
  deriveAutoRenews,
  derivePaymentTerms,
  pruneEmpty,
};
