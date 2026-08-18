'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { IdempotencyStore, buildEventKey } = require(
  path.join(__dirname, '..', 'src', 'app', 'functions', 'SalesbricksWebhook.js'),
);

test('a repeated event key is reported as a duplicate', () => {
  const store = new IdempotencyStore();
  assert.equal(store.checkAndRecord('event:evt_1'), false);
  assert.equal(store.checkAndRecord('event:evt_1'), true);
  assert.equal(store.checkAndRecord('event:evt_2'), false);
});

test('a null event key never dedupes', () => {
  const store = new IdempotencyStore();
  assert.equal(store.checkAndRecord(null), false);
  assert.equal(store.checkAndRecord(null), false);
});

test('entries expire once past the TTL', () => {
  let now = 1_000_000;
  const store = new IdempotencyStore({ ttlMs: 1000, now: () => now });
  assert.equal(store.checkAndRecord('event:evt_1'), false);
  now += 500;
  assert.equal(store.checkAndRecord('event:evt_1'), true, 'still within TTL');
  now += 1000;
  assert.equal(store.checkAndRecord('event:evt_1'), false, 'TTL elapsed, treated as new');
});

test('the cache is bounded and evicts oldest first', () => {
  const store = new IdempotencyStore({ maxEntries: 3 });
  for (const key of ['a', 'b', 'c', 'd']) store.checkAndRecord(key);
  assert.equal(store.seenEvents.size, 3);
  assert.equal(store.checkAndRecord('a'), false, 'oldest entry was evicted');
  assert.equal(store.checkAndRecord('d'), true, 'newest entry is retained');
});

test('an out-of-order redelivery is reported as stale', () => {
  const store = new IdempotencyStore();
  assert.equal(store.isStale('order:o1', '2026-03-02T00:00:00Z'), false);
  assert.equal(store.isStale('order:o1', '2026-03-01T00:00:00Z'), true, 'older payload is stale');
  assert.equal(store.isStale('order:o1', '2026-03-03T00:00:00Z'), false, 'newer payload proceeds');
  assert.equal(store.isStale('order:o2', '2026-01-01T00:00:00Z'), false, 'scoped per object');
});

test('a missing or unparseable updated_at never blocks processing', () => {
  const store = new IdempotencyStore();
  assert.equal(store.isStale('order:o1', null), false);
  assert.equal(store.isStale('order:o1', 'garbage'), false);
  assert.equal(store.isStale(null, '2026-03-01T00:00:00Z'), false);
});

test('the event key prefers the Salesbricks event id', () => {
  assert.equal(
    buildEventKey({ eventId: 'evt_9', eventType: 'order.complete', objectId: 'order:o1', updatedAt: 't' }),
    'event:evt_9',
  );
});

test('the event key falls back to type + object + updated_at', () => {
  assert.equal(
    buildEventKey({ eventType: 'order.complete', objectId: 'order:o1', updatedAt: '2026-03-01T00:00:00Z' }),
    'composite:order.complete:order:o1:2026-03-01T00:00:00Z',
  );
  assert.equal(buildEventKey({ eventType: 'order.complete' }), null);
  assert.equal(buildEventKey({}), null);
});
