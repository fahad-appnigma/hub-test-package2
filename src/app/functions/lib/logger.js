'use strict';

/**
 * Structured logging helper.
 *
 * Serverless logs are retrieved with `hs project logs`. Every line is emitted as
 * a single JSON object so that log aggregation stays parseable, and so that a
 * failed delivery can be replayed from the recorded payload.
 *
 * Nothing that could contain a credential is ever logged: the HMAC signature
 * header and the injected secrets are redacted at the boundary.
 */

const REDACTED = '[redacted]';
const SENSITIVE_HEADERS = new Set([
  'x-salesbricks-key',
  'authorization',
  'cookie',
  'x-api-key',
]);

function redactHeaders(headers) {
  const safe = {};
  for (const [key, value] of Object.entries(headers || {})) {
    safe[key] = SENSITIVE_HEADERS.has(String(key).toLowerCase()) ? REDACTED : value;
  }
  return safe;
}

function emit(level, message, details) {
  const line = { level, message, ...details };
  const serialized = safeStringify(line);
  if (level === 'error') {
    console.error(serialized);
  } else if (level === 'warn') {
    console.warn(serialized);
  } else {
    console.log(serialized);
  }
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch (err) {
    return JSON.stringify({ level: 'error', message: 'log_serialization_failed', error: String(err) });
  }
}

module.exports = {
  REDACTED,
  redactHeaders,
  info: (message, details) => emit('info', message, details),
  warn: (message, details) => emit('warn', message, details),
  error: (message, details) => emit('error', message, details),
};
