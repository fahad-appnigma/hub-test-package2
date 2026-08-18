'use strict';

const path = require('path');

const FUNCTIONS = path.join(__dirname, '..', 'src', 'app', 'functions');

/**
 * Build a fake `fetch` that replays a queue of responses and records every
 * call, so tests can assert on the exact HubSpot and Salesbricks requests made.
 */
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

module.exports = { FUNCTIONS, stubFetch };
