'use strict';

/**
 * Duplicate-delivery suppression.
 *
 * Salesbricks retries deliveries, so the same event can arrive more than once.
 * Two independent guards are applied:
 *
 *  1. An event-key cache -- the Salesbricks event id, or a composite of event
 *     type + object id + `updated_at` when no event id is present.
 *  2. A monotonic `updated_at` guard per object, so a delayed redelivery cannot
 *     overwrite newer state with older state.
 *
 * The cache lives in the warm container and does not survive a cold start, so
 * it reduces duplicate work rather than guaranteeing exactly-once. That is
 * sufficient because every write this app performs is a PATCH of absolute
 * values: replaying an event produces the same record state, never a drift.
 */

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 500;

class IdempotencyStore {
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now || (() => Date.now());
    this.seenEvents = new Map();
    this.latestUpdatedAt = new Map();
  }

  prune() {
    const cutoff = this.now() - this.ttlMs;
    for (const [key, seenAt] of this.seenEvents) {
      if (seenAt < cutoff) this.seenEvents.delete(key);
    }
    // Map preserves insertion order, so the oldest keys are dropped first.
    while (this.seenEvents.size > this.maxEntries) {
      const oldest = this.seenEvents.keys().next().value;
      this.seenEvents.delete(oldest);
    }
  }

  /**
   * Record an event key and report whether it had already been seen.
   * @returns {boolean} true when this is a duplicate delivery
   */
  checkAndRecord(eventKey) {
    if (!eventKey) return false;
    this.prune();
    if (this.seenEvents.has(eventKey)) return true;
    this.seenEvents.set(eventKey, this.now());
    // Prune again so the bound holds after the insert, not just before it.
    this.prune();
    return false;
  }

  /**
   * Report whether `updatedAt` is older than the newest value already applied
   * to `objectKey`, and record it when it is not.
   * @returns {boolean} true when the payload is stale and should be skipped
   */
  isStale(objectKey, updatedAt) {
    if (!objectKey || !updatedAt) return false;
    const incoming = Date.parse(updatedAt);
    if (Number.isNaN(incoming)) return false;

    const previous = this.latestUpdatedAt.get(objectKey);
    if (previous !== undefined && incoming < previous) return true;

    this.latestUpdatedAt.set(objectKey, incoming);
    while (this.latestUpdatedAt.size > this.maxEntries) {
      const oldest = this.latestUpdatedAt.keys().next().value;
      this.latestUpdatedAt.delete(oldest);
    }
    return false;
  }

  reset() {
    this.seenEvents.clear();
    this.latestUpdatedAt.clear();
  }
}

/** Build the dedupe key for an event, preferring the Salesbricks event id. */
function buildEventKey({ eventId, eventType, objectId, updatedAt }) {
  if (eventId) return `event:${eventId}`;
  if (!eventType || !objectId) return null;
  return `composite:${eventType}:${objectId}:${updatedAt || ''}`;
}

const sharedStore = new IdempotencyStore();

module.exports = {
  DEFAULT_TTL_MS,
  DEFAULT_MAX_ENTRIES,
  IdempotencyStore,
  buildEventKey,
  sharedStore,
};
