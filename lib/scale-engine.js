'use strict';

/**
 * ArixSchool 2.2 High-Concurrency & Failsafe Scale Engine
 *
 * Zero-dependency resilience primitives designed for extreme concurrent traffic
 * on serverless runtimes (Vercel + Supabase):
 *   1. LruTtlCache       - Strict O(1) memory-bounded LRU cache with TTL & prefix invalidation
 *   2. Singleflight      - In-flight request coalescing (1,000 concurrent callers -> 1 DB hit)
 *   3. CircuitBreaker    - Adaptive CLOSED -> OPEN -> HALF_OPEN (strict single-probe lock)
 *   4. ResilientFetch    - Timeout-bounded fetch with jittered backoff for idempotent/transient faults
 *   5. chunkedInQuery    - Safe <=80-ID PostgREST .in() batching with bounded parallelism
 *   6. shouldRunPeriodic - Throttled maintenance gate (prevents table-lock storms under burst load)
 *   7. mapWithConcurrency- Bounded parallel runner with optional wall-clock deadline
 */

class LruTtlCache {
  constructor({ maxEntries = 2000, defaultTtlMs = 15000 } = {}) {
    this.maxEntries = Math.max(16, Number(maxEntries) || 2000);
    this.defaultTtlMs = Math.max(0, Number(defaultTtlMs) || 15000);
    this._map = new Map();
    this._inFlight = new Map();
    this.stats = { hits: 0, misses: 0, coalesced: 0, evictions: 0 };
  }

  get size() {
    return this._map.size;
  }

  get(key) {
    const entry = this._map.get(key);
    if (!entry) {
      this.stats.misses += 1;
      return undefined;
    }
    if (Date.now() > entry.expiresAt) {
      this._map.delete(key);
      this.stats.misses += 1;
      return undefined;
    }
    // Refresh recency (O(1) in JS Map)
    this._map.delete(key);
    this._map.set(key, entry);
    this.stats.hits += 1;
    return entry.value;
  }

  set(key, value, ttlMs = this.defaultTtlMs) {
    const rawTtl = ttlMs === undefined ? this.defaultTtlMs : Number(ttlMs);
    const ttl = Number.isFinite(rawTtl) ? rawTtl : this.defaultTtlMs;
    if (ttl <= 0) {
      this._map.delete(key);
      return value;
    }
    if (this._map.has(key)) {
      this._map.delete(key);
    } else if (this._map.size >= this.maxEntries) {
      // Evict oldest entry (Map iterates in insertion order)
      const oldestKey = this._map.keys().next().value;
      if (oldestKey !== undefined) {
        this._map.delete(oldestKey);
        this.stats.evictions += 1;
      }
    }
    this._map.set(key, { value, expiresAt: Date.now() + ttl });
    return value;
  }

  delete(key) {
    this._inFlight.delete(key);
    return this._map.delete(key);
  }

  invalidatePrefix(prefix) {
    const p = String(prefix || '');
    if (!p) return 0;
    let removed = 0;
    for (const k of this._map.keys()) {
      if (String(k).startsWith(p)) {
        this._map.delete(k);
        removed += 1;
      }
    }
    for (const k of this._inFlight.keys()) {
      if (String(k).startsWith(p)) {
        this._inFlight.delete(k);
      }
    }
    return removed;
  }

  clear() {
    this._map.clear();
    this._inFlight.clear();
  }

  /**
   * Singleflight cache loader:
   *  - Returns cached value immediately if fresh (when ttlMs > 0).
   *  - Coalesces concurrent misses for the same key into a single loader invocation.
   *  - Never caches rejected promises (instant recovery on transient errors).
   */
  async getOrLoad(key, ttlMs, loader, shouldCache = () => true) {
    const rawTtl = ttlMs === undefined ? this.defaultTtlMs : Number(ttlMs);
    const effectiveTtl = Number.isFinite(rawTtl) ? rawTtl : this.defaultTtlMs;

    if (effectiveTtl > 0) {
      const cached = this.get(key);
      if (cached !== undefined) return cached;
    }

    const existing = this._inFlight.get(key);
    if (existing) {
      this.stats.coalesced += 1;
      return existing;
    }

    const promise = (async () => {
      try {
        const result = await loader();
        if (effectiveTtl > 0 && result !== undefined && shouldCache(result)) {
          this.set(key, result, effectiveTtl);
        }
        return result;
      } finally {
        if (this._inFlight.get(key) === promise) {
          this._inFlight.delete(key);
        }
      }
    })();

    this._inFlight.set(key, promise);
    return promise;
  }
}

class CircuitBreaker {
  constructor({ name = 'upstream', failureThreshold = 4, resetTimeoutMs = 15000, probeTimeoutMs = 0 } = {}) {
    this.name = name;
    this.failureThreshold = Math.max(1, Number(failureThreshold) || 4);
    this.resetTimeoutMs = Math.max(1000, Number(resetTimeoutMs) || 15000);
    this.probeTimeoutMs = Math.max(5000, Number(probeTimeoutMs) || this.resetTimeoutMs);
    this.state = 'CLOSED'; // CLOSED | OPEN | HALF_OPEN
    this.failures = 0;
    this.openedAt = 0;
    this.probeInFlight = false;
    this.probeStartedAt = 0;
  }

  /**
   * Returns true if a request may proceed.
   * In HALF_OPEN state, strictly enforces a single-probe lock so concurrent callers
   * cannot flood a recovering upstream service.
   * Callers MUST invoke recordSuccess(), recordFailure(), or releaseProbe() when finished.
   */
  canRequest() {
    const now = Date.now();
    if (this.state === 'CLOSED') return true;
    if (this.state === 'OPEN') {
      if (now - this.openedAt >= this.resetTimeoutMs) {
        this.state = 'HALF_OPEN';
        this.probeInFlight = true;
        this.probeStartedAt = now;
        return true;
      }
      return false;
    }
    // HALF_OPEN: strictly allow at most ONE probe at a time
    if (this.probeInFlight) {
      // Failsafe against leaked probes (e.g. abrupt abort without finally)
      if (this.probeStartedAt > 0 && (now - this.probeStartedAt) >= this.probeTimeoutMs) {
        this.probeStartedAt = now;
        return true;
      }
      return false;
    }
    this.probeInFlight = true;
    this.probeStartedAt = now;
    return true;
  }

  /**
   * Releases a HALF_OPEN probe lock if the probe exited without recording
   * success or failure (e.g., cancelled/aborted externally).
   */
  releaseProbe() {
    if (this.state === 'HALF_OPEN' && this.probeInFlight) {
      this.probeInFlight = false;
      this.probeStartedAt = 0;
    }
  }

  recordSuccess() {
    this.failures = 0;
    this.state = 'CLOSED';
    this.openedAt = 0;
    this.probeInFlight = false;
    this.probeStartedAt = 0;
  }

  recordFailure() {
    const wasHalfOpen = this.state === 'HALF_OPEN';
    this.failures += 1;
    this.probeInFlight = false;
    this.probeStartedAt = 0;
    if (wasHalfOpen || this.failures >= this.failureThreshold) {
      this.state = 'OPEN';
      this.openedAt = Date.now();
    }
  }

  reset() {
    this.failures = 0;
    this.state = 'CLOSED';
    this.openedAt = 0;
    this.probeInFlight = false;
    this.probeStartedAt = 0;
  }

  getStatus() {
    return {
      name: this.name,
      state: this.state,
      failures: this.failures,
      openedAt: this.openedAt,
      probeInFlight: this.probeInFlight
    };
  }
}

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 502, 503, 504]);
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Wraps global `fetch` with per-attempt AbortSignal timeout and automatic
 * jittered exponential backoff for strictly idempotent HTTP methods.
 */
function createResilientFetch({ timeoutMs = 12000, maxRetries = 2, baseDelayMs = 180 } = {}) {
  return async function resilientFetch(input, init = {}) {
    const method = String((init && init.method) || 'GET').toUpperCase();
    const canRetry = IDEMPOTENT_METHODS.has(method);
    const attempts = canRetry ? (1 + Math.max(0, maxRetries)) : 1;
    let lastError = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const controller = new AbortController();
      const externalSignal = init && init.signal;
      let onExternalAbort = null;
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort(externalSignal.reason);
        } else {
          onExternalAbort = () => controller.abort(externalSignal.reason);
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      const timer = setTimeout(() => controller.abort(new Error('Upstream request timeout')), timeoutMs);

      try {
        const res = await fetch(input, { ...init, signal: controller.signal });
        clearTimeout(timer);
        if (externalSignal && onExternalAbort) externalSignal.removeEventListener('abort', onExternalAbort);

        if (canRetry && TRANSIENT_HTTP_STATUSES.has(res.status) && attempt < attempts - 1) {
          // Drain body to release underlying socket cleanly
          try { await res.arrayBuffer(); } catch {}
          const retryAfterSec = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
          const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 && retryAfterSec <= 5
            ? retryAfterSec * 1000
            : Math.min(2000, baseDelayMs * Math.pow(2, attempt)) + Math.floor(Math.random() * 120);
          await sleep(waitMs);
          continue;
        }
        return res;
      } catch (err) {
        clearTimeout(timer);
        if (externalSignal && onExternalAbort) externalSignal.removeEventListener('abort', onExternalAbort);
        lastError = err;
        if (!canRetry || (externalSignal && externalSignal.aborted) || attempt >= attempts - 1) {
          throw err;
        }
        const waitMs = Math.min(2000, baseDelayMs * Math.pow(2, attempt)) + Math.floor(Math.random() * 120);
        await sleep(waitMs);
      }
    }
    throw lastError || new Error('Upstream request failed');
  };
}

/**
 * Safely executes a PostgREST `.in()` query across arbitrarily large ID lists
 * by chunking into <=80-ID batches with bounded concurrency.
 */
async function chunkedInQuery(ids, queryBatchFn, { chunkSize = 80, concurrency = 4 } = {}) {
  const unique = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];
  if (!unique.length) return [];
  const size = Math.max(1, Math.min(100, Number(chunkSize) || 80));
  const chunks = [];
  for (let i = 0; i < unique.length; i += size) {
    chunks.push(unique.slice(i, i + size));
  }
  const results = await mapWithConcurrency(chunks, queryBatchFn, { concurrency });
  const merged = [];
  for (const part of results) {
    if (Array.isArray(part)) merged.push(...part);
  }
  return merged;
}

/**
 * Bounded-concurrency async mapper with optional wall-clock deadline.
 */
async function mapWithConcurrency(items, worker, { concurrency = 4, deadlineMs = 0 } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const limit = Math.max(1, Math.min(list.length, Number(concurrency) || 4));
  const out = new Array(list.length);
  const startedAt = Date.now();
  let cursor = 0;

  async function runWorker() {
    while (true) {
      if (deadlineMs > 0 && (Date.now() - startedAt) >= deadlineMs) return;
      const idx = cursor++;
      if (idx >= list.length) return;
      out[idx] = await worker(list[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return out;
}

const periodicGates = new Map();

/**
 * Returns true at most once per `intervalMs` per named gate in this warm runtime.
 * Eliminates thundering-herd cleanup DELETEs during massive concurrent login spikes.
 */
function shouldRunPeriodic(gateName, intervalMs = 5 * 60 * 1000) {
  const now = Date.now();
  const last = periodicGates.get(gateName) || 0;
  if (now - last < intervalMs) return false;
  if (periodicGates.size > 500) {
    const oldest = periodicGates.keys().next().value;
    if (oldest !== undefined) periodicGates.delete(oldest);
  }
  periodicGates.set(gateName, now);
  return true;
}

function resetPeriodicGates() {
  periodicGates.clear();
}

module.exports = {
  LruTtlCache,
  CircuitBreaker,
  createResilientFetch,
  chunkedInQuery,
  mapWithConcurrency,
  shouldRunPeriodic,
  resetPeriodicGates
};
