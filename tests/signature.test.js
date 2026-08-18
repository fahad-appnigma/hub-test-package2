'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');

const signature = require(path.join(__dirname, '..', 'src', 'app', 'functions', 'SalesbricksWebhook.js'));

const TOKEN = 'sb_test_api_token';
const RAW = '{"event_type":"order.complete","order":{"id":"ord_1"}}';
const VALID = crypto.createHmac('sha512', TOKEN).update(RAW, 'utf8').digest('base64');

test('computeSignature produces base64 HMAC-SHA512 of the raw body', () => {
  assert.equal(signature.computeSignature(TOKEN, RAW), VALID);
  // 512-bit digest -> 88 base64 characters
  assert.equal(VALID.length, 88);
});

test('a matching signature verifies', () => {
  const result = signature.verifyRequest(
    { headers: { 'X-SALESBRICKS-KEY': VALID }, rawBody: RAW },
    TOKEN,
  );
  assert.equal(result.valid, true);
  assert.equal(result.exact, true);
});

test('header lookup is case-insensitive', () => {
  for (const header of ['x-salesbricks-key', 'X-Salesbricks-Key', 'X-SALESBRICKS-KEY']) {
    const result = signature.verifyRequest({ headers: { [header]: VALID }, rawBody: RAW }, TOKEN);
    assert.equal(result.valid, true, `expected ${header} to be accepted`);
  }
});

test('a tampered body is rejected', () => {
  const result = signature.verifyRequest(
    { headers: { 'x-salesbricks-key': VALID }, rawBody: RAW.replace('ord_1', 'ord_2') },
    TOKEN,
  );
  assert.equal(result.valid, false);
  assert.equal(result.reason, 'signature_mismatch');
});

test('a signature made with the wrong token is rejected', () => {
  const forged = crypto.createHmac('sha512', 'wrong_token').update(RAW, 'utf8').digest('base64');
  const result = signature.verifyRequest({ headers: { 'x-salesbricks-key': forged }, rawBody: RAW }, TOKEN);
  assert.equal(result.valid, false);
  assert.equal(result.reason, 'signature_mismatch');
});

test('a missing signature header is rejected', () => {
  const result = signature.verifyRequest({ headers: {}, rawBody: RAW }, TOKEN);
  assert.equal(result.valid, false);
  assert.equal(result.reason, 'missing_signature_header');
});

test('a missing api token secret is rejected rather than skipping verification', () => {
  const result = signature.verifyRequest({ headers: { 'x-salesbricks-key': VALID }, rawBody: RAW }, null);
  assert.equal(result.valid, false);
  assert.equal(result.reason, 'missing_api_token_secret');
});

test('sha256 truncation of a valid signature does not verify', () => {
  const truncated = VALID.slice(0, 44);
  const result = signature.verifyRequest({ headers: { 'x-salesbricks-key': truncated }, rawBody: RAW }, TOKEN);
  assert.equal(result.valid, false);
});

test('constantTimeEquals matches string equality without throwing on length mismatch', () => {
  assert.equal(signature.constantTimeEquals('abc', 'abc'), true);
  assert.equal(signature.constantTimeEquals('abc', 'abcd'), false);
  assert.equal(signature.constantTimeEquals('', ''), true);
  assert.equal(signature.constantTimeEquals('abc', null), false);
});

test('extractRawBody prefers raw bytes and flags a re-serialised object', () => {
  assert.deepEqual(signature.extractRawBody({ rawBody: RAW }), { raw: RAW, exact: true });
  assert.deepEqual(signature.extractRawBody({ body: RAW }), { raw: RAW, exact: true });
  assert.deepEqual(signature.extractRawBody({ body: Buffer.from(RAW) }), { raw: RAW, exact: true });

  const fromObject = signature.extractRawBody({ body: { a: 1 } });
  assert.equal(fromObject.raw, '{"a":1}');
  assert.equal(fromObject.exact, false);
});
