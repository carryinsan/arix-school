'use strict';

/**
 * ArixSchool 2.3 — Structured Error Monitoring, Telemetry & Alerting
 *
 * Zero-dependency observability engine designed for Vercel serverless + Supabase:
 *  - Emits structured JSON logs compatible with Vercel Log Drains / Datadog / BetterStack
 *  - Scrubs passwords, tokens, cookies, OTPs, and auth headers before logging or alerting
 *  - Tracks rolling per-instance request, 5xx, 429, degraded-state, and latency metrics
 *  - Dispatches cooldown-deduplicated, non-blocking alerts to optional ALERT_WEBHOOK_URL
 *    and/or SENTRY_DSN (standard Sentry Envelope HTTP API)
 */

const crypto = require('node:crypto');

const SENSITIVE_KEY_RE = /^(password|newpassword|password_hash|password_salt|token|token_hash|secret|code|code_hash|otp|cookie|authorization|apikey|api_key|service_role|session|x-api-key)$/i;
const MAX_LATENCY_SAMPLES = 500;
const DEFAULT_ALERT_COOLDOWN_MS = 60000;
const STARTED_AT = Date.now();

const state = {
  totalRequests: 0,
  error5xxCount: 0,
  rateLimit429Count: 0,
  degradedEventsCount: 0,
  recentErrors: [],
  latencySamplesMs: [],
  alertCooldowns: new Map(),
  lastAlertAt: null
};

function scrubValue(value, depth = 0) {
  if (depth > 5) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/arixschool_session=[^;\s]+/gi, 'arixschool_session=[REDACTED]')
      .slice(0, 500);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map(v => scrubValue(v, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = scrubValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function parseSentryDsn(dsn) {
  if (!dsn || typeof dsn !== 'string') return null;
  try {
    const u = new URL(dsn.trim());
    const publicKey = u.username;
    const projectId = u.pathname.replace(/^\/+/, '').split('/')[0];
    if (!publicKey || !projectId) return null;
    return {
      endpoint: `${u.protocol}//${u.host}/api/${projectId}/envelope/`,
      authHeader: `Sentry sentry_version=7, sentry_client=arixschool/2.3.0, sentry_key=${publicKey}`
    };
  } catch {
    return null;
  }
}

function shouldDispatchAlert(fingerprint, cooldownMs = DEFAULT_ALERT_COOLDOWN_MS) {
  const now = Date.now();
  const prev = state.alertCooldowns.get(fingerprint) || 0;
  if (now - prev < cooldownMs) return false;
  if (state.alertCooldowns.size > 500) {
    const oldestKey = state.alertCooldowns.keys().next().value;
    if (oldestKey !== undefined) state.alertCooldowns.delete(oldestKey);
  }
  state.alertCooldowns.set(fingerprint, now);
  state.lastAlertAt = new Date(now).toISOString();
  return true;
}

function dispatchExternalAlert(event) {
  const webhookUrl = String(process.env.ALERT_WEBHOOK_URL || '').trim();
  const sentryCfg = parseSentryDsn(process.env.SENTRY_DSN || '');
  const tasks = [];

  if (webhookUrl && /^https?:\/\//i.test(webhookUrl)) {
    const payload = {
      service: 'arixschool',
      environment: process.env.VERCEL_ENV || process.env.NODE_ENV || 'development',
      severity: event.severity || 'error',
      eventType: event.eventType || 'api_error',
      message: event.message,
      requestId: event.requestId || null,
      code: event.code || null,
      timestamp: event.timestamp,
      context: event.context || {}
    };
    tasks.push(
      fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3000)
      }).catch(() => {})
    );
  }

  if (sentryCfg) {
    const eventId = crypto.randomBytes(16).toString('hex');
    const header = JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString() });
    const itemHeader = JSON.stringify({ type: 'event' });
    const itemPayload = JSON.stringify({
      event_id: eventId,
      timestamp: Math.floor(Date.now() / 1000),
      level: event.severity === 'warning' ? 'warning' : 'error',
      platform: 'node',
      environment: process.env.VERCEL_ENV || process.env.NODE_ENV || 'development',
      release: 'arixschool@2.3.0',
      message: event.message,
      tags: {
        eventType: event.eventType || 'api_error',
        code: event.code || 'UNHANDLED'
      },
      extra: event.context || {}
    });
    const envelope = `${header}\n${itemHeader}\n${itemPayload}\n`;
    tasks.push(
      fetch(sentryCfg.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-sentry-envelope',
          'X-Sentry-Auth': sentryCfg.authHeader
        },
        body: envelope,
        signal: AbortSignal.timeout(3000)
      }).catch(() => {})
    );
  }

  if (!tasks.length) return Promise.resolve(false);
  return Promise.allSettled(tasks).then(() => true);
}

function recordRequestMetric({ status = 200, latencyMs = 0 } = {}) {
  state.totalRequests += 1;
  if (status >= 500) state.error5xxCount += 1;
  if (status === 429) state.rateLimit429Count += 1;
  if (Number.isFinite(latencyMs) && latencyMs >= 0) {
    state.latencySamplesMs.push(Math.round(latencyMs));
    if (state.latencySamplesMs.length > MAX_LATENCY_SAMPLES) {
      state.latencySamplesMs.shift();
    }
  }
}

function reportError(error, context = {}) {
  const safeContext = scrubValue(context || {});
  const message = scrubValue(
    error && error.message ? String(error.message) : String(error || 'Unhandled error')
  );
  const code = (error && error.code) || safeContext.code || 'UNHANDLED_ERROR';
  const requestId = safeContext.requestId || crypto.randomUUID();
  const timestamp = new Date().toISOString();

  state.error5xxCount += 1;
  const entry = {
    timestamp,
    severity: 'error',
    eventType: 'api_error',
    requestId,
    code,
    message,
    context: safeContext
  };

  state.recentErrors.push({ timestamp, requestId, code, message });
  if (state.recentErrors.length > 25) state.recentErrors.shift();

  const fingerprint = `err:${code}:${message.slice(0, 80)}`;
  if (shouldDispatchAlert(fingerprint)) {
    void dispatchExternalAlert(entry);
  }
  return entry;
}

function alertDegradedState(component, reason, context = {}) {
  const safeContext = scrubValue(context || {});
  const safeReason = scrubValue(String(reason || 'degraded'));
  const timestamp = new Date().toISOString();
  state.degradedEventsCount += 1;

  const entry = {
    timestamp,
    severity: 'warning',
    eventType: 'degraded_state',
    code: `DEGRADED_${String(component || 'SYSTEM').toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`,
    message: `${component}: ${safeReason}`,
    context: safeContext
  };

  const fingerprint = `deg:${component}:${safeReason.slice(0, 80)}`;
  if (shouldDispatchAlert(fingerprint)) {
    void dispatchExternalAlert(entry);
  }
  return entry;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function getHealthMetrics() {
  const sorted = [...state.latencySamplesMs].sort((a, b) => a - b);
  return {
    uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000),
    totalRequests: state.totalRequests,
    error5xxCount: state.error5xxCount,
    rateLimit429Count: state.rateLimit429Count,
    degradedEventsCount: state.degradedEventsCount,
    latencyMs: {
      samples: sorted.length,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99)
    },
    alertingConfigured: Boolean(
      String(process.env.ALERT_WEBHOOK_URL || '').trim() ||
      parseSentryDsn(process.env.SENTRY_DSN || '')
    ),
    lastAlertAt: state.lastAlertAt,
    recentErrorCount: state.recentErrors.length
  };
}

function resetMonitoringState() {
  state.totalRequests = 0;
  state.error5xxCount = 0;
  state.rateLimit429Count = 0;
  state.degradedEventsCount = 0;
  state.recentErrors.length = 0;
  state.latencySamplesMs.length = 0;
  state.alertCooldowns.clear();
  state.lastAlertAt = null;
}

module.exports = {
  scrubValue,
  parseSentryDsn,
  recordRequestMetric,
  reportError,
  alertDegradedState,
  getHealthMetrics,
  resetMonitoringState
};
