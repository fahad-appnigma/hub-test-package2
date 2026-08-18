'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const m = require(path.join(__dirname, '..', 'src', 'app', 'functions', 'SalesbricksWebhook.js'));

test('enum normalisation collapses casing, spacing and separators', () => {
  assert.equal(m.normalizeEnum('Closed Lost'), 'closed_lost');
  assert.equal(m.normalizeEnum('CLOSED-LOST'), 'closed_lost');
  assert.equal(m.normalizeEnum('closedLost'), 'closed_lost');
  assert.equal(m.normalizeEnum('  Building  '), 'building');
  assert.equal(m.normalizeEnum('Semi Annually'), 'semi_annually');
  assert.equal(m.normalizeEnum('All Upfront'), 'all_upfront');
  assert.equal(m.normalizeEnum(''), null);
  assert.equal(m.normalizeEnum(null), null);
});

test('every documented order stage maps onto a known option', () => {
  for (const stage of ['building', 'sent', 'closed', 'closed_lost']) {
    assert.equal(m.toOption(stage, m.ORDER_STAGES), stage);
  }
  assert.equal(m.toOption('Closed Lost', m.ORDER_STAGES), 'closed_lost');
});

test('every documented billing schedule maps onto a known option', () => {
  for (const schedule of ['monthly', 'quarterly', 'semi_annually', 'annually', 'all_upfront']) {
    assert.equal(m.toOption(schedule, m.BILLING_SCHEDULES), schedule);
  }
});

test('an unknown option is passed through normalised rather than dropped', () => {
  assert.equal(m.toOption('Some New Stage', m.ORDER_STAGES), 'some_new_stage');
});

test('dates are truncated to midnight-UTC YYYY-MM-DD', () => {
  assert.equal(m.toHubSpotDate('2026-03-01T12:34:56Z'), '2026-03-01');
  assert.equal(m.toHubSpotDate('2026-03-01T23:59:59.999Z'), '2026-03-01');
  assert.equal(m.toHubSpotDate('2026-03-01'), '2026-03-01');
  assert.equal(m.toHubSpotDate(1772000000000), '2026-02-25');
  assert.equal(m.toHubSpotDate(1772000000), '2026-02-25', 'seconds are upscaled to ms');
  assert.equal(m.toHubSpotDate('not-a-date'), null);
  assert.equal(m.toHubSpotDate(null), null);
  assert.equal(m.toHubSpotDate(''), null);
});

test('amounts tolerate formatted currency strings', () => {
  assert.equal(m.toAmount(12000), 12000);
  assert.equal(m.toAmount('12000.50'), 12000.5);
  assert.equal(m.toAmount('$12,000.50'), 12000.5);
  assert.equal(m.toAmount('-500'), -500);
  assert.equal(m.toAmount(null), null);
  assert.equal(m.toAmount('n/a'), null);
});

test('auto-renew resolves to the Yes/No single-select values', () => {
  assert.equal(m.deriveAutoRenews({ auto_renews: true }), 'Yes');
  assert.equal(m.deriveAutoRenews({ auto_renew: 'false' }), 'No');
  assert.equal(m.deriveAutoRenews({ is_auto_renew: 1 }), 'Yes');
  assert.equal(m.deriveAutoRenews({ renewal: { auto_renew: false } }), 'No');
  assert.equal(m.deriveAutoRenews({}), null);
  assert.equal(m.deriveAutoRenews(null), null);
});

test('payment terms are read from either the flat or nested shape', () => {
  assert.equal(m.derivePaymentTerms({ payment_terms_text: 'Net 30' }), 'Net 30');
  assert.equal(m.derivePaymentTerms({ payment_terms: { text: 'Net 45' } }), 'Net 45');
  assert.equal(m.derivePaymentTerms({ payment_terms: 'Net 60' }), 'Net 60');
  assert.equal(m.derivePaymentTerms({ payment_terms_text: '   ' }), null);
  assert.equal(m.derivePaymentTerms({}), null);
});

test('pruneEmpty drops absent values so a PATCH never blanks a property', () => {
  assert.deepEqual(
    m.pruneEmpty({ a: 1, b: null, c: undefined, d: '', e: 0, f: 'x' }),
    { a: 1, e: 0, f: 'x' },
  );
});

test('invoice event types map to the documented status options', () => {
  assert.equal(m.INVOICE_STATUS_BY_EVENT['invoice.start'], 'started');
  assert.equal(m.INVOICE_STATUS_BY_EVENT['invoice.past.due'], 'past_due');
  assert.equal(m.INVOICE_STATUS_BY_EVENT['invoice.payment.succeeded'], 'paid');
  assert.equal(m.INVOICE_STATUS_BY_EVENT['invoice.payment.failed'], 'failed');
});
