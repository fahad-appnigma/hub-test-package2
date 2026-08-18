'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');

const API_TOKEN = 'sb_test_api_token';
process.env.SALESBRICKS_API_TOKEN = API_TOKEN;
process.env.HUBSPOT_PRIVATE_APP_TOKEN = 'hs_test_private_app_token';

const FUNCTIONS = path.join(__dirname, '..', 'src', 'app', 'functions');
const { stubFetch } = require('./helpers');

/**
 * Reload the entrypoint with a clean module cache so each test starts with an
 * empty idempotency store.
 */
function freshMain() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(FUNCTIONS)) delete require.cache[key];
  }
  return require(path.join(FUNCTIONS, 'SalesbricksWebhook.js')).main;
}

/** Build the request context HubSpot hands a public endpoint function. */
function request(bodyObject, options = {}) {
  const raw = JSON.stringify(bodyObject);
  const token = options.token ?? API_TOKEN;
  const sig = options.signature
    ?? crypto.createHmac('sha512', token).update(raw, 'utf8').digest('base64');
  return {
    method: options.method || 'POST',
    headers: { 'content-type': 'application/json', 'x-salesbricks-key': sig },
    body: bodyObject,
    rawBody: raw,
  };
}

function withStubbedFetch(queue, fn) {
  const fetch = stubFetch(queue);
  const original = globalThis.fetch;
  globalThis.fetch = fetch.impl;
  return Promise.resolve(fn(fetch)).finally(() => {
    globalThis.fetch = original;
  });
}

const ORDER_EVENT = {
  event_type: 'order.complete',
  event_id: 'evt_order_1',
  order: {
    id: 'ord_abc',
    crm_opportunity_id: '11111111111',
    stage: 'closed',
    order_type: 'new_business',
    arr: 120000,
    grand_total: 360000,
    billing_schedule: 'annually',
    starts_at: '2026-04-01T00:00:00Z',
    updated_at: '2026-03-15T18:04:00Z',
  },
};

test('a request with a bad signature is rejected with 400 and never reaches HubSpot', async () => {
  const main = freshMain();
  await withStubbedFetch([], async (fetch) => {
    const res = await main(request(ORDER_EVENT, { signature: 'not-a-real-signature' }));
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'invalid_signature');
    assert.equal(fetch.calls.length, 0);
  });
});

test('a signature made with the wrong token is rejected with 400', async () => {
  const main = freshMain();
  await withStubbedFetch([], async (fetch) => {
    const res = await main(request(ORDER_EVENT, { token: 'attacker_token' }));
    assert.equal(res.statusCode, 400);
    assert.equal(fetch.calls.length, 0);
  });
});

test('a body altered after signing is rejected with 400', async () => {
  const main = freshMain();
  const ctx = request(ORDER_EVENT);
  ctx.rawBody = ctx.rawBody.replace('360000', '1');
  await withStubbedFetch([], async (fetch) => {
    const res = await main(ctx);
    assert.equal(res.statusCode, 400);
    assert.equal(fetch.calls.length, 0);
  });
});

test('a missing signature header is rejected with 400', async () => {
  const main = freshMain();
  const ctx = request(ORDER_EVENT);
  delete ctx.headers['x-salesbricks-key'];
  await withStubbedFetch([], async (fetch) => {
    const res = await main(ctx);
    assert.equal(res.statusCode, 400);
    assert.equal(fetch.calls.length, 0);
  });
});

test('a non-POST request is rejected with 405', async () => {
  const main = freshMain();
  const res = await main(request(ORDER_EVENT, { method: 'GET' }));
  assert.equal(res.statusCode, 405);
});

test('a valid order event returns 200 and patches the deal', async () => {
  const main = freshMain();
  await withStubbedFetch([{ status: 200, body: { id: '11111111111' } }], async (fetch) => {
    const res = await main(request(ORDER_EVENT));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.processed, true);
    assert.equal(fetch.calls.length, 1);
    assert.match(fetch.calls[0].url, /\/crm\/v3\/objects\/deals\/11111111111$/);
    assert.equal(fetch.calls[0].headers.Authorization, 'Bearer hs_test_private_app_token');
  });
});

test('every subscribed order event routes to a deal update', async () => {
  const events = [
    'order.stage.change',
    'order.complete',
    'order.closed.lost',
    'order.closed.delete',
    'order.end',
    'order.new-ramping-period',
    'order.terminated',
  ];
  for (const eventType of events) {
    const main = freshMain();
    const body = { ...ORDER_EVENT, event_type: eventType, event_id: `evt_${eventType}` };
    await withStubbedFetch([{ status: 200, body: {} }], async (fetch) => {
      const res = await main(request(body));
      assert.equal(res.statusCode, 200, eventType);
      assert.equal(res.body.processed, true, eventType);
      assert.equal(fetch.calls.length, 1, eventType);
      assert.match(fetch.calls[0].url, /\/objects\/deals\//, eventType);
    });
  }
});

test('every subscribed invoice event routes to a deal update', async () => {
  const events = [
    'invoice.start',
    'invoice.past.due',
    'invoice.payment.succeeded',
    'invoice.payment.failed',
  ];
  for (const eventType of events) {
    const main = freshMain();
    const body = {
      event_type: eventType,
      event_id: `evt_${eventType}`,
      invoice: {
        id: 'inv_1',
        invoice_number: 'INV-001',
        due_at: '2026-05-01T00:00:00Z',
        order: { crm_opportunity_id: '22222222222' },
      },
    };
    await withStubbedFetch([{ status: 200, body: {} }], async (fetch) => {
      const res = await main(request(body));
      assert.equal(res.statusCode, 200, eventType);
      assert.equal(fetch.calls.length, 1, eventType);
      assert.match(fetch.calls[0].url, /\/objects\/deals\/22222222222$/, eventType);
    });
  }
});

test('subscription.inactive routes to a company update via GraphQL enrichment', async () => {
  const main = freshMain();
  const body = {
    event_type: 'subscription.inactive',
    event_id: 'evt_sub_1',
    subscription: { id: 'sub_1', customer: { id: 'cus_123' } },
  };
  await withStubbedFetch(
    [
      { status: 200, body: { data: { customer: { id: 'cus_123', status: 'terminated' } } } },
      { status: 200, body: { results: [{ id: '99999' }] } },
      { status: 200, body: {} },
    ],
    async (fetch) => {
      const res = await main(request(body));
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.processed, true);
      assert.equal(fetch.calls.length, 3);
      assert.match(fetch.calls[2].url, /\/objects\/companies\/99999$/);
    },
  );
});

test('a duplicate delivery is acknowledged without a second HubSpot write', async () => {
  const main = freshMain();
  await withStubbedFetch([{ status: 200, body: {} }], async (fetch) => {
    const first = await main(request(ORDER_EVENT));
    assert.equal(first.body.processed, true);

    const second = await main(request(ORDER_EVENT));
    assert.equal(second.statusCode, 200);
    assert.equal(second.body.processed, false);
    assert.equal(second.body.reason, 'duplicate_event');
    assert.equal(fetch.calls.length, 1, 'the duplicate must not re-write the deal');
  });
});

test('an out-of-order redelivery does not overwrite newer state', async () => {
  const main = freshMain();
  const newer = {
    ...ORDER_EVENT,
    event_id: 'evt_new',
    order: { ...ORDER_EVENT.order, stage: 'closed', updated_at: '2026-03-15T18:04:00Z' },
  };
  const older = {
    ...ORDER_EVENT,
    event_id: 'evt_old',
    order: { ...ORDER_EVENT.order, stage: 'sent', updated_at: '2026-03-10T09:00:00Z' },
  };
  await withStubbedFetch([{ status: 200, body: {} }], async (fetch) => {
    await main(request(newer));
    const res = await main(request(older));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.reason, 'stale_event');
    assert.equal(fetch.calls.length, 1);
  });
});

test('a HubSpot failure is still acknowledged with 200 so Salesbricks does not retry', async () => {
  const main = freshMain();
  await withStubbedFetch(
    [{ status: 400, body: { message: 'Property "salesbricks_arr" does not exist' } }],
    async (fetch) => {
      const res = await main(request(ORDER_EVENT));
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.processed, false);
      assert.equal(res.body.result.status, 'failed');
      assert.equal(fetch.calls.length, 1);
    },
  );
});

test('an unsubscribed event type is acknowledged and ignored', async () => {
  const main = freshMain();
  await withStubbedFetch([], async (fetch) => {
    const res = await main(request({ event_type: 'order.something.else', order: { id: 'x' } }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.processed, false);
    assert.equal(res.body.reason, 'event_unsupported');
    assert.equal(fetch.calls.length, 0);
  });
});

test('a payload with no event type is acknowledged and ignored', async () => {
  const main = freshMain();
  await withStubbedFetch([], async (fetch) => {
    const res = await main(request({ order: { id: 'x' } }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.reason, 'event_unknown');
    assert.equal(fetch.calls.length, 0);
  });
});

test('a total HubSpot outage is contained, acknowledged, and stays inside the 15s function timeout', async () => {
  const main = freshMain();
  const original = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('ECONNREFUSED'); };
  const startedAt = Date.now();
  try {
    const res = await main(request(ORDER_EVENT));
    const elapsedMs = Date.now() - startedAt;
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.processed, false);
    // 1s + 2s + 4s of backoff, capped by DEFAULT_MAX_TOTAL_DELAY_MS.
    assert.ok(elapsedMs < 15000, `retry budget must fit the function timeout, took ${elapsedMs}ms`);
  } finally {
    globalThis.fetch = original;
  }
});
