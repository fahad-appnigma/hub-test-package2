'use strict';

const path = require('path');

const LIB = path.join(__dirname, '..', 'src', 'app', 'functions', 'lib');
const ENTRYPOINT = path.join(__dirname, '..', 'src', 'app', 'functions', 'SalesbricksWebhook.js');

/** Build a fake `fetch` that replays queued responses and records the calls. */
function stubFetch(queue) {
  const calls = [];
  const responses = [...queue];
  const impl = async (url, options = {}) => {
    calls.push({
      url,
      method: options.method,
      headers: options.headers,
      body: options.body ? JSON.parse(options.body) : null,
    });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch call to ${url}`);
    if (next.networkError) throw new Error(next.networkError);
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: { get: (name) => (next.headers || {})[String(name).toLowerCase()] || null },
      text: async () => (typeof next.body === 'string' ? next.body : JSON.stringify(next.body ?? {})),
    };
  };
  return { impl, calls, remaining: () => responses.length };
}

/** Re-require the function modules with a clean module cache. */
function loadFresh() {
  for (const key of Object.keys(require.cache)) {
    if (key.includes(path.join('src', 'app', 'functions'))) delete require.cache[key];
  }
  return {
    entrypoint: require(ENTRYPOINT),
    signature: require(path.join(LIB, 'signature.js')),
    handlers: require(path.join(LIB, 'handlers.js')),
    hubspot: require(path.join(LIB, 'hubspot.js')),
    idempotency: require(path.join(LIB, 'idempotency.js')),
  };
}

/** Build a signed request context the way HubSpot would present it. */
function signedContext(bodyObject, apiToken, overrides = {}) {
  const crypto = require('crypto');
  const raw = JSON.stringify(bodyObject);
  const sig = crypto.createHmac('sha512', apiToken).update(raw, 'utf8').digest('base64');
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-SALESBRICKS-KEY': sig, ...(overrides.headers || {}) },
    body: bodyObject,
    rawBody: raw,
    ...overrides,
  };
}

module.exports = { LIB, ENTRYPOINT, stubFetch, loadFresh, signedContext };
