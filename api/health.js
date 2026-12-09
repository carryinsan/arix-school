'use strict';

/**
 * ArixSchool 2.3 — Health, Readiness & Observability Endpoint (`/api/health`)
 *
 * - Public GET `/api/health`: returns minimal safe status (`healthy` | `degraded`)
 *   without exposing internal metrics, environment flags, or database details.
 * - Authenticated GET `/api/health` (`Authorization: Bearer <MONITORING_SECRET|CRON_SECRET>`):
 *   returns detailed telemetry (Redis circuit-breaker state, cache stats, rolling error/429
 *   metrics, alerting configuration, and optional `?deep=1` live Supabase connectivity check).
 */

const crypto = require('node:crypto');
const { getClient, json, sendError, fail, getRateLimitStatus, _internals } = require('../lib/security');
const { getHealthMetrics } = require('../lib/monitoring');

function constantTimeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAuthorizedMonitor(req) {
  const authHeader = String(req.headers?.authorization || '').trim();
  if (!authHeader.startsWith('Bearer ')) return false;
  const candidates = [
    String(process.env.MONITORING_SECRET || '').trim(),
    String(process.env.CRON_SECRET || '').trim()
  ].filter(s => s.length >= 16);
  return candidates.some(secret => constantTimeEqual(authHeader, `Bearer ${secret}`));
}

async function handle(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    fail(405, 'Method not allowed.');
  }

  const rlStatus = getRateLimitStatus();
  const isDegraded = Boolean(rlStatus.circuitBreaker && rlStatus.circuitBreaker.state === 'OPEN');
  const authorized = isAuthorizedMonitor(req);

  if (!authorized) {
    return json(res, isDegraded ? 503 : 200, {
      ok: !isDegraded,
      status: isDegraded ? 'degraded' : 'healthy',
      version: '2.3.0',
      timestamp: new Date().toISOString()
    });
  }

  const url = new URL(req.url || '/api/health', 'https://localhost');
  const deep = url.searchParams.get('deep') === '1';
  let database = { checked: false, ok: null, latencyMs: null };

  if (deep) {
    const t0 = Date.now();
    try {
      const db = getClient();
      const { error } = await db.from('schools').select('id').limit(1);
      database = {
        checked: true,
        ok: !error,
        latencyMs: Date.now() - t0
      };
    } catch {
      database = {
        checked: true,
        ok: false,
        latencyMs: Date.now() - t0
      };
    }
  }

  const overallOk = !isDegraded && (!database.checked || database.ok);
  return json(res, overallOk ? 200 : 503, {
    ok: overallOk,
    status: overallOk ? 'healthy' : 'degraded',
    version: '2.3.0',
    timestamp: new Date().toISOString(),
    rateLimiter: rlStatus,
    caches: {
      sessionEntries: _internals.sessionCache.size,
      schoolEntries: _internals.schoolCache.size
    },
    metrics: getHealthMetrics(),
    database
  });
}

module.exports = async function healthHandler(req, res) {
  try {
    return await handle(req, res);
  } catch (error) {
    return sendError(res, error);
  }
};
module.exports.handle = handle;
module.exports.isAuthorizedMonitor = isAuthorizedMonitor;
