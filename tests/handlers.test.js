'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const LIB = path.join(__dirname, '..', 'src', 'app', 'functions', 'lib');
const handlers = require(path.join(LIB, 'handlers.js'));
const { DEAL_PROPERTIES, COMPANY_PROPERTIES } = require(path.join(LIB, 'mappings.js'));
const { stubFetch } = require('./helpers');

// The function reads its credentials from injected secrets; set them before the
// modules that capture them are exercised.
process.env.SALESBRICKS_API_TOKEN = 'sb_test_api_token';
process.env.HUBSPOT_PRIVATE_APP_TOKEN = 'hs_test_private_app_token';

const ORDER = {
  id: 'ord_abc',
  crm_opportunity_id: '11111111111',
  stage: 'closed',
  order_type: 'New Business',
  arr: 120000,
  grand_total: 360000,
  billing_schedule: 'Annually',
  starts_at: '2026-04-01T00:00:00Z',
  ends_at: '2029-03-31T00:00:00Z',
  closed_at: '2026-03-15T18:04:00Z',
  auto_renews: true,
  payment_terms_text: 'Net 30',
  agreement_number: 'AGR-9',
  buyer: { id: 'cus_123' },
  updated_at: '2026-03-15T18:04:00Z',
};

test('an order maps onto the full deal property set', () => {
  const props = handlers.buildDealProperties(ORDER, 'order.stage.change');
  assert.deepEqual(props, {
    [DEAL_PROPERTIES.ORDER_ID]: 'ord_abc',
    [DEAL_PROPERTIES.ORDER_STAGE]: 'closed',
    [DEAL_PROPERTIES.ORDER_TYPE]: 'new_business',
    [DEAL_PROPERTIES.ARR]: 120000,
    [DEAL_PROPERTIES.CONTRACT_VALUE]: 360000,
    [DEAL_PROPERTIES.BILLING_SCHEDULE]: 'annually',
    [DEAL_PROPERTIES.STARTS_AT]: '2026-04-01',
    [DEAL_PROPERTIES.ENDS_AT]: '2029-03-31',
    [DEAL_PROPERTIES.CLOSED_AT]: '2026-03-15',
    [DEAL_PROPERTIES.AUTO_RENEWS]: 'Yes',
    [DEAL_PROPERTIES.PAYMENT_TERMS]: 'Net 30',
  });
});

test('the standard deal amount is written only on order.complete', () => {
  assert.equal(handlers.buildDealProperties(ORDER, 'order.complete').amount, 360000);
  for (const event of ['order.stage.change', 'order.closed.lost', 'order.end', 'order.terminated']) {
    assert.equal(
      handlers.buildDealProperties(ORDER, event).amount,
      undefined,
      `${event} must not overwrite the deal amount`,
    );
  }
});

test('a partial order writes only the fields it carries', () => {
  const props = handlers.buildDealProperties({ id: 'ord_x', stage: 'sent' }, 'order.stage.change');
  assert.deepEqual(props, {
    [DEAL_PROPERTIES.ORDER_ID]: 'ord_x',
    [DEAL_PROPERTIES.ORDER_STAGE]: 'sent',
  });
});

test('an order event patches the linked deal', async () => {
  const fetch = stubFetch([{ status: 200, body: { id: '11111111111' } }]);
  const result = await handlers.handleOrderEvent(
    { event_type: 'order.complete', order: ORDER },
    'order.complete',
    { fetchImpl: fetch.impl },
  );

  assert.equal(result.status, 'updated');
  assert.equal(result.dealId, '11111111111');
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].method, 'PATCH');
  assert.match(fetch.calls[0].url, /\/crm\/v3\/objects\/deals\/11111111111$/);
  assert.equal(fetch.calls[0].body.properties.amount, 360000);
});

test('an order with no crm_opportunity_id is skipped without calling HubSpot', async () => {
  const fetch = stubFetch([]);
  const result = await handlers.handleOrderEvent(
    { event_type: 'order.end', order: { id: 'ord_unlinked', stage: 'closed' } },
    'order.end',
    { fetchImpl: fetch.impl },
  );
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'order_not_linked_to_deal');
  assert.equal(fetch.calls.length, 0);
});

test('a HubSpot 429 is retried and then succeeds', async () => {
  const fetch = stubFetch([
    { status: 429, body: { message: 'rate limited' } },
    { status: 200, body: { id: '11111111111' } },
  ]);
  const result = await handlers.handleOrderEvent(
    { order: ORDER },
    'order.stage.change',
    { fetchImpl: fetch.impl, initialDelayMs: 1 },
  );
  assert.equal(result.status, 'updated');
  assert.equal(fetch.calls.length, 2);
});

test('a persistent HubSpot 400 is reported as failed, not retried', async () => {
  const fetch = stubFetch([{ status: 400, body: { message: 'Property ... does not exist' } }]);
  const result = await handlers.handleOrderEvent(
    { order: ORDER },
    'order.stage.change',
    { fetchImpl: fetch.impl, initialDelayMs: 1 },
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.httpStatus, 400);
  assert.equal(fetch.calls.length, 1, '4xx other than 429 must not be retried');
});

test('each invoice event stamps the matching status on the deal', async () => {
  const cases = [
    ['invoice.start', 'started'],
    ['invoice.past.due', 'past_due'],
    ['invoice.payment.succeeded', 'paid'],
    ['invoice.payment.failed', 'failed'],
  ];
  for (const [eventType, expected] of cases) {
    const fetch = stubFetch([{ status: 200, body: {} }]);
    const body = {
      event_type: eventType,
      invoice: {
        id: 'inv_1',
        invoice_number: 'INV-001',
        due_at: '2026-05-01T00:00:00Z',
        paid_at: eventType === 'invoice.payment.succeeded' ? '2026-04-28T10:00:00Z' : null,
        order: { crm_opportunity_id: '22222222222' },
      },
    };
    const result = await handlers.handleInvoiceEvent(body, eventType, { fetchImpl: fetch.impl });
    assert.equal(result.status, 'updated', eventType);
    const props = fetch.calls[0].body.properties;
    assert.equal(props[DEAL_PROPERTIES.INVOICE_STATUS], expected, eventType);
    assert.equal(props[DEAL_PROPERTIES.INVOICE_DUE_AT], '2026-05-01');
    if (eventType === 'invoice.payment.succeeded') {
      assert.equal(props[DEAL_PROPERTIES.INVOICE_PAID_AT], '2026-04-28');
    }
  }
});

test('a paid timestamp is recovered from the payments array when absent on the invoice', () => {
  const props = handlers.buildInvoiceProperties(
    {
      id: 'inv_2',
      due_at: '2026-05-01T00:00:00Z',
      payments: [
        { status: 'FAILED', created_at: '2026-04-20T00:00:00Z' },
        { status: 'SUCCEEDED', paid_at: '2026-04-27T09:00:00Z' },
      ],
    },
    'invoice.payment.succeeded',
  );
  assert.equal(props[DEAL_PROPERTIES.INVOICE_PAID_AT], '2026-04-27');
  assert.equal(props[DEAL_PROPERTIES.INVOICE_STATUS], 'paid');
});

test('a failed payment does not produce a paid timestamp', () => {
  const props = handlers.buildInvoiceProperties(
    { id: 'inv_3', due_at: '2026-05-01T00:00:00Z', payments: [{ status: 'FAILED' }] },
    'invoice.payment.failed',
  );
  assert.equal(props[DEAL_PROPERTIES.INVOICE_STATUS], 'failed');
  assert.equal(props[DEAL_PROPERTIES.INVOICE_PAID_AT], undefined);
});

test('a customer record maps onto the company property set', () => {
  const props = handlers.buildCompanyProperties({
    id: 'cus_123',
    status: 'Terminating',
    customer_since_date: '2024-01-15T00:00:00Z',
    next_renewal_date: '2027-04-01T00:00:00Z',
    total_arr: 240000,
    total_committed_current_spend: 480000,
    total_expected_renewal_spend: 260000,
    billing_frequency: 'Quarterly',
    termination_date: '2026-12-31T00:00:00Z',
  });
  assert.deepEqual(props, {
    [COMPANY_PROPERTIES.CUSTOMER_STATUS]: 'terminating',
    [COMPANY_PROPERTIES.CUSTOMER_SINCE_DATE]: '2024-01-15',
    [COMPANY_PROPERTIES.NEXT_RENEWAL_DATE]: '2027-04-01',
    [COMPANY_PROPERTIES.TOTAL_ARR]: 240000,
    [COMPANY_PROPERTIES.TOTAL_COMMITTED_SPEND]: 480000,
    [COMPANY_PROPERTIES.TOTAL_EXPECTED_RENEWAL]: 260000,
    [COMPANY_PROPERTIES.BILLING_FREQUENCY]: 'quarterly',
    [COMPANY_PROPERTIES.TERMINATION_DATE]: '2026-12-31',
  });
});

test('subscription.inactive enriches from GraphQL then patches the company', async () => {
  const fetch = stubFetch([
    { status: 200, body: { data: { customer: { id: 'cus_123', status: 'Terminated', total_arr: 0 } } } },
    { status: 200, body: { results: [{ id: '99999' }] } },
    { status: 200, body: { id: '99999' } },
  ]);
  const result = await handlers.handleSubscriptionEvent(
    { event_type: 'subscription.inactive', subscription: { customer: { id: 'cus_123' } } },
    'subscription.inactive',
    { fetchImpl: fetch.impl },
  );

  assert.equal(result.status, 'updated');
  assert.equal(result.companyId, '99999');
  assert.match(fetch.calls[0].url, /api\.salesbricks\.com\/api\/v1\/graphql$/);
  assert.equal(fetch.calls[0].headers['X-SALESBRICKS-KEY'], process.env.SALESBRICKS_API_TOKEN);
  assert.match(fetch.calls[1].url, /\/crm\/v3\/objects\/companies\/search$/);
  assert.equal(fetch.calls[1].body.filterGroups[0].filters[0].propertyName, 'salesbricks_customer_id');
  assert.match(fetch.calls[2].url, /\/crm\/v3\/objects\/companies\/99999$/);
  assert.equal(fetch.calls[2].body.properties[COMPANY_PROPERTIES.CUSTOMER_STATUS], 'terminated');
});

test('a GraphQL error body is surfaced as a failure, not written to HubSpot', async () => {
  const fetch = stubFetch([
    { status: 200, body: { errors: [{ message: 'Cannot query field "total_arr"' }] } },
  ]);
  const result = await handlers.handleSubscriptionEvent(
    { subscription: { customer: { id: 'cus_123' } } },
    'subscription.inactive',
    { fetchImpl: fetch.impl },
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'graphql_errors');
  assert.equal(fetch.calls.length, 1, 'no HubSpot write may follow a failed enrichment');
});

test('an unlinked company is skipped rather than created', async () => {
  const fetch = stubFetch([
    { status: 200, body: { data: { customer: { id: 'cus_777', status: 'Active' } } } },
    { status: 200, body: { results: [] } },
  ]);
  const result = await handlers.handleSubscriptionEvent(
    { subscription: { customer: { id: 'cus_777' } } },
    'subscription.inactive',
    { fetchImpl: fetch.impl },
  );
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'company_not_linked');
  assert.equal(fetch.calls.length, 2);
});
