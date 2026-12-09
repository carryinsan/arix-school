'use strict';
const crypto = require('node:crypto');
const { compactAuditMetadata } = require('./storage-optimizer');
const net = require('node:net');
const { createClient } = require('@supabase/supabase-js');

const COOKIE_NAME = 'arixschool_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 10;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_SANITIZE_DEPTH = 20;
const MAX_SANITIZE_NODES = 60000;
const BODY_READ_TIMEOUT_MS = 15000;
const localBuckets = new Map();
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_AUDIT_KEYS = new Set([
  'password', 'newpassword', 'password_hash', 'password_salt',
  'token', 'token_hash', 'secret', 'code', 'code_hash', 'otp', 'cookie', 'authorization'
]);
const BIDI_SPOOF_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\uFEFF]/g;

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || null;
  }
}

function fail(status, message, code) {
  throw new HttpError(status, message, code);
}

function getEnv(name) {
  return String(process.env[name] || '').trim();
}

function getClient() {
  const url = getEnv('SUPABASE_URL');
  const key = getEnv('SUPABASE_SECRET_KEY') || getEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) fail(503, 'The server is not configured yet. Ask the administrator to finish setup.', 'CONFIG');
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  });
}

function assertSecrets() {
  const sessionSecret = getEnv('SESSION_SECRET');
  const passwordPepper = getEnv('PASSWORD_PEPPER');
  if (sessionSecret.length < 32 || passwordPepper.length < 32) {
    fail(503, 'Server security settings are incomplete. Ask the administrator to finish setup.', 'CONFIG');
  }
}

function setSecurityHeaders(res) {
  if (res.headersSent) return;
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Vary', 'Origin, Cookie');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Download-Options', 'noopen');
  res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  if (!res.getHeader('X-Request-Id')) {
    res.setHeader('X-Request-Id', crypto.randomUUID());
  }
}

function json(res, status, data) {
  setSecurityHeaders(res);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

function sanitizeDeep(value, depth = 0, state = { nodes: 0 }) {
  if (depth > MAX_SANITIZE_DEPTH) fail(400, 'Request payload is nested too deeply.');
  state.nodes += 1;
  if (state.nodes > MAX_SANITIZE_NODES) fail(400, 'Request payload contains too many fields.');
  if (Array.isArray(value)) {
    return value.map(item => sanitizeDeep(item, depth + 1, state));
  }
  if (value && typeof value === 'object') {
    const clean = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(k)) continue;
      clean[k] = sanitizeDeep(v, depth + 1, state);
    }
    return Object.assign({}, clean);
  }
  if (typeof value === 'string' && value.includes('\0')) return value.replace(/\0/g, '');
  return value;
}

function jsonObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(400, 'A JSON object is required.');
  }
  return sanitizeDeep(value);
}

function parseBody(req) {
  const declaredLength = Number(req.headers && req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    fail(413, 'Request is too large.', 'PAYLOAD_TOO_LARGE');
  }
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > MAX_BODY_BYTES) fail(413, 'Request is too large.');
      const text = req.body.toString('utf8').trim();
      if (!text) return {};
      try { return jsonObject(JSON.parse(text)); }
      catch (e) { if (e instanceof HttpError) throw e; fail(400, 'Please send valid JSON.'); }
    }
    if (typeof req.body === 'object') {
      try {
        if (Buffer.byteLength(JSON.stringify(req.body)) > MAX_BODY_BYTES) fail(413, 'Request is too large.');
      } catch (e) {
        if (e instanceof HttpError) throw e;
        fail(400, 'Please send valid JSON.');
      }
      return jsonObject(req.body);
    }
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body) > MAX_BODY_BYTES) fail(413, 'Request is too large.');
      const text = req.body.trim();
      if (!text) return {};
      try { return jsonObject(JSON.parse(text)); }
      catch (e) { if (e instanceof HttpError) throw e; fail(400, 'Please send valid JSON.'); }
    }
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    let bytes = 0;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      finish(new HttpError(408, 'Request timed out while reading body.', 'TIMEOUT'));
    }, BODY_READ_TIMEOUT_MS);

    req.on('data', chunk => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        finish(new HttpError(413, 'Request is too large.', 'PAYLOAD_TOO_LARGE'));
        try { req.destroy(); } catch {}
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (settled) return;
      if (!raw.trim()) return finish(null, {});
      try { finish(null, jsonObject(JSON.parse(raw))); }
      catch (e) { finish(e instanceof HttpError ? e : new HttpError(400, 'Please send valid JSON.')); }
    });
    req.on('error', err => finish(err));
  });
}

function assertPost(req) {
  if (req.method !== 'POST') fail(405, 'Use POST for this endpoint.');
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) fail(415, 'Content-Type must be application/json.');
}

function assertOrigin(req) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site === 'cross-site') fail(403, 'Cross-site requests are not allowed.');
  const origin = req.headers.origin;
  if (origin === 'null') fail(403, 'Request origin could not be verified.');
  if (!origin) {
    if (process.env.NODE_ENV === 'production' || process.env.VERCEL) {
      fail(403, 'A same-origin request is required.');
    }
    return;
  }
  let expected = getEnv('APP_ORIGIN');
  if (!expected) {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
    if (!host) fail(403, 'Request origin could not be verified.');
    expected = `${proto}://${String(host).split(',')[0].trim()}`;
  }
  try {
    if (new URL(origin).origin !== new URL(expected).origin) {
      fail(403, 'Request origin could not be verified.');
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    fail(403, 'Request origin could not be verified.');
  }
}

function clientIp(req) {
  const peer = String(req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
  if (process.env.VERCEL === '1' || process.env.VERCEL === 'true') {
    const candidate = String(req.headers['x-real-ip'] || '').trim();
    if (candidate && net.isIP(candidate.replace(/^\[|\]$/g, ''))) {
      return candidate.replace(/^\[|\]$/g, '').slice(0, 100);
    }
  }
  return net.isIP(peer) ? peer : 'unknown';
}

function keyHash(value) {
  assertSecrets();
  return crypto.createHmac('sha256', getEnv('SESSION_SECRET')).update(String(value)).digest('hex');
}

function transcriptSignature(payload) {
  const digest = keyHash(`transcript:${payload}`).toUpperCase();
  return `ARX-VER-${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}`;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function rateLimit(key, max, windowSeconds) {
  assertSecrets();
  const url = getEnv('UPSTASH_REDIS_REST_URL').replace(/\/$/, '');
  const token = getEnv('UPSTASH_REDIS_REST_TOKEN');
  const safeKey = `arixschool:rl:${keyHash(key)}`;
  if (url && token) {
    const headers = { Authorization: `Bearer ${token}` };
    try {
      const timeout = () => AbortSignal.timeout(4000);
      const incrRes = await fetch(`${url}/incr/${encodeURIComponent(safeKey)}`, { headers, method: 'POST', signal: timeout() });
      if (!incrRes.ok) fail(503, 'Security rate-limiting is temporarily unavailable. Please retry shortly.', 'RATE_LIMIT_UNAVAILABLE');
      const incr = await incrRes.json();
      const count = Number(incr.result);
      if (!Number.isFinite(count)) fail(503, 'Security rate-limiting is temporarily unavailable.', 'RATE_LIMIT_UNAVAILABLE');
      if (count === 1) {
        const expireRes = await fetch(`${url}/expire/${encodeURIComponent(safeKey)}/${windowSeconds}`, { headers, method: 'POST', signal: timeout() });
        if (!expireRes.ok) fail(503, 'Security rate-limiting is temporarily unavailable. Please retry shortly.', 'RATE_LIMIT_UNAVAILABLE');
      } else if (count > max) {
        // Self-healing guard: if a prior crash left a key without TTL, restore expiration so no user/IP is permanently locked out.
        try {
          const ttlRes = await fetch(`${url}/ttl/${encodeURIComponent(safeKey)}`, { headers, method: 'POST', signal: timeout() });
          if (ttlRes.ok) {
            const ttlData = await ttlRes.json();
            if (Number(ttlData.result) === -1) {
              await fetch(`${url}/expire/${encodeURIComponent(safeKey)}/${windowSeconds}`, { headers, method: 'POST', signal: timeout() });
            }
          }
        } catch {}
        fail(429, 'Too many attempts. Please wait a little and try again.', 'RATE_LIMITED');
      }
      return;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      fail(503, 'Security rate-limiting is temporarily unavailable. Please retry shortly.', 'RATE_LIMIT_UNAVAILABLE');
    }
  }
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production') {
    fail(503, 'Rate-limiting is not configured. Set the Upstash REST URL and token.', 'CONFIG');
  }
  const now = Date.now();
  if (localBuckets.size > 10000) {
    for (const [storedKey, stored] of localBuckets) {
      if (now - stored.start > 3600 * 1000) localBuckets.delete(storedKey);
    }
  }
  const bucket = localBuckets.get(safeKey);
  if (!bucket || now - bucket.start > windowSeconds * 1000) {
    localBuckets.set(safeKey, { start: now, count: 1 });
  } else {
    bucket.count += 1;
    if (bucket.count > max) fail(429, 'Too many attempts. Please wait a little and try again.', 'RATE_LIMITED');
  }
}

function scrypt(password, salt) {
  assertSecrets();
  return new Promise((resolve, reject) => {
    crypto.scrypt(`${password}\0${getEnv('PASSWORD_PEPPER')}`, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, key) => {
      if (err) reject(err);
      else resolve(key.toString('hex'));
    });
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scrypt(password, salt);
  return { password_salt: salt, password_hash: hash };
}

async function verifyPassword(password, salt, expected) {
  if (typeof password !== 'string' || typeof salt !== 'string' || !salt || typeof expected !== 'string' || !expected) return false;
  if (!/^[0-9a-f]+$/i.test(expected) || expected.length % 2 !== 0) return false;
  const actual = await scrypt(password, salt);
  const a = Buffer.from(actual, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function randomId(prefix, bytes = 8) {
  return `${prefix}${crypto.randomBytes(bytes).toString('hex').toUpperCase()}`;
}

function randomPassword(length = 18) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%*-_';
  let out = '';
  for (let i = 0; i < length; i++) out += chars[crypto.randomInt(0, chars.length)];
  return out;
}

function codeHash(challengeId, code) {
  return keyHash(`email-code:${challengeId}:${code}`);
}

function readCookie(req, name) {
  const source = String(req.headers.cookie || '');
  for (const part of source.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); }
      catch { return ''; }
    }
  }
  return '';
}

function isSecureRequest(req) {
  return Boolean(process.env.VERCEL)
    || String(req.headers['x-forwarded-proto'] || '').includes('https')
    || process.env.NODE_ENV === 'production';
}

function cookieOptions(req, maxAge) {
  const secure = isSecureRequest(req);
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Priority=High; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

async function createSession(req, res, db, userId) {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = keyHash(`session:${rawToken}`);
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
  const { error } = await db.from('login_sessions').insert({ token_hash: tokenHash, user_id: userId, expires_at: expiresAt });
  if (error) throw new Error('session insert failed');
  const secure = isSecureRequest(req);
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(rawToken)}; Path=/; HttpOnly; SameSite=Lax; Priority=High; Max-Age=${SESSION_TTL_SECONDS}${secure ? '; Secure' : ''}`);
}

async function destroySession(req, res, db) {
  const token = readCookie(req, COOKIE_NAME);
  if (token && token.length >= 24 && token.length <= 256) {
    const tokenHash = keyHash(`session:${token}`);
    await db.from('login_sessions').delete().eq('token_hash', tokenHash);
  }
  res.setHeader('Set-Cookie', cookieOptions(req, 0));
}

async function destroyAllUserSessions(req, res, db, userId) {
  if (userId) {
    await db.from('login_sessions').delete().eq('user_id', userId);
  }
  res.setHeader('Set-Cookie', cookieOptions(req, 0));
}

async function getSessionUser(req, db) {
  const token = readCookie(req, COOKIE_NAME);
  if (!token || token.length < 24 || token.length > 256 || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  const tokenHash = keyHash(`session:${token}`);
  const { data: session, error: se } = await db
    .from('login_sessions')
    .select('user_id,expires_at')
    .eq('token_hash', tokenHash)
    .gt('expires_at', new Date().toISOString())
    .maybeSingle();
  if (se) throw new Error('session lookup failed');
  if (!session) return null;
  const { data: user, error } = await db
    .from('school_users')
    .select('id,school_id,role,login_id,email,full_name,active,created_at')
    .eq('id', session.user_id)
    .maybeSingle();
  if (error) throw new Error('user lookup failed');
  if (!user || !user.active) return null;
  return user;
}

function requireUser(user, roles) {
  if (!user) fail(401, 'Please sign in to continue.', 'AUTH_REQUIRED');
  if (roles && !roles.includes(user.role)) fail(403, 'You do not have permission to perform this action.', 'FORBIDDEN');
}

function textField(value, name, min = 1, max = 160, optional = false) {
  if (optional && (value === undefined || value === null || String(value).trim() === '')) return null;
  if (typeof value !== 'string' && typeof value !== 'number') fail(400, `${name} is required.`);
  const result = String(value).normalize('NFC').replace(BIDI_SPOOF_RE, '').trim();
  if (result.length < min || result.length > max) fail(400, `${name} must be between ${min} and ${max} characters.`);
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(result)) fail(400, `${name} contains invalid characters.`);
  return result;
}

function safeSearchToken(value, max = 100) {
  if (value === undefined || value === null) return '';
  return String(value)
    .normalize('NFC')
    .replace(BIDI_SPOOF_RE, '')
    .replace(/[%_,()\\."*']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function validUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function strictIsoDateTime(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function scrubAuditMeta(value, depth = 0) {
  if (depth > 6) return null;
  if (Array.isArray(value)) return value.slice(0, 50).map(v => scrubAuditMeta(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(k) || SENSITIVE_AUDIT_KEYS.has(String(k).toLowerCase())) continue;
      out[k] = scrubAuditMeta(v, depth + 1);
    }
    return out;
  }
  return value;
}

async function audit(db, user, action, entityType, entityId, metadata = {}) {
  try {
    const safeMeta = compactAuditMetadata(scrubAuditMeta(JSON.parse(JSON.stringify(metadata || {}))));
    await db.from('audit_events').insert({
      school_id: user.school_id,
      actor_user_id: user.id,
      action: String(action).slice(0, 80),
      entity_type: String(entityType || '').slice(0, 60),
      entity_id: entityId || null,
      metadata: safeMeta
    });
  } catch {
    /* Audit logging must never expose internals to callers; primary writes remain authoritative. */
  }
}

function sendError(res, error) {
  if (error instanceof HttpError) {
    return json(res, error.status, { ok: false, error: error.message, code: error.code || null });
  }
  const reqId = (res && !res.headersSent && res.getHeader && res.getHeader('X-Request-Id')) || crypto.randomUUID();
  console.error(`[ArixSchool API][${reqId}]`, error && error.message ? error.message : 'Unhandled error');
  return json(res, 500, {
    ok: false,
    error: 'Something went wrong. Please retry. If this continues, contact your school administrator.',
    requestId: reqId
  });
}

module.exports = {
  HttpError, fail, getEnv, getClient, assertSecrets, json, parseBody, sanitizeDeep, assertPost,
  assertOrigin, clientIp, keyHash, transcriptSignature, timingSafeEqualStr, rateLimit, hashPassword,
  verifyPassword, randomId, randomPassword, codeHash, readCookie, createSession, destroySession,
  destroyAllUserSessions, getSessionUser, requireUser, textField, safeSearchToken, validUuid,
  strictIsoDateTime, audit, sendError
};
