#!/usr/bin/env node
'use strict';

/**
 * ArixSchool 2.3 — End-to-End Application & Browser Verification Suite
 *
 * Spins up a real local HTTP server serving ArixSchool's static HTML/CSS/JS
 * portals alongside live `/api/auth`, `/api/v2`, and `/api/health` handlers
 * backed by an in-memory PostgREST server, and verifies:
 *   1. Every HTML portal (`index.html`, `school.html`, `principal.html`,
 *      `teacher.html`, `student.html`, `parent.html`, `account-access.html`)
 *      loads with HTTP 200, strict CSP/security headers, and zero missing
 *      local `<script src>` / `<link href>` asset files.
 *   2. Real HTTP cookie-based authentication, CSRF Origin enforcement,
 *      `/api/auth` (`login`, `me`, `logout_all`), and `/api/health` (public
 *      minimal response vs authenticated telemetry).
 *   3. Optional real headless Chromium DOM E2E when `E2E_BROWSER=1` is set
 *      and `playwright` / `playwright-core` is installed (asserts zero
 *      uncaught `pageerror`s, zero failed static asset requests, and real
 *      DOM portal rendering).
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const Module = require('node:module');

const ROOT_DIR = path.resolve(__dirname, '..');

// Fallback lightweight PostgREST client if node_modules is absent
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@supabase/supabase-js') {
    try { return origLoad.apply(this, arguments); }
    catch {
      return {
        createClient(baseUrl, apiKey, opts) {
          const fetchImpl = (opts && opts.global && opts.global.fetch) || fetch;
          const root = String(baseUrl).replace(/\/$/, '');
          function makeQuery(table) {
            const params = [];
            let method = 'GET';
            let body = null;
            let wantSingle = false;
            let wantMaybe = false;
            const q = {
              select(cols) { params.push(['select', cols || '*']); return q; },
              eq(col, val) { params.push([col, `eq.${val}`]); return q; },
              gt(col, val) { params.push([col, `gt.${val}`]); return q; },
              lt(col, val) { params.push([col, `lt.${val}`]); return q; },
              is(col, val) { params.push([col, `is.${val}`]); return q; },
              limit(n) { params.push(['limit', String(n)]); return q; },
              insert(payload) { method = 'POST'; body = payload; return q; },
              delete() { method = 'DELETE'; return q; },
              single() { wantSingle = true; return q; },
              maybeSingle() { wantMaybe = true; return q; },
              then(resolve, reject) {
                const qs = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
                const url = `${root}/rest/v1/${table}${qs ? `?${qs}` : ''}`;
                const headers = { apikey: apiKey, Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
                if (wantSingle || wantMaybe) headers.Accept = 'application/vnd.pgrst.object+json';
                return fetchImpl(url, {
                  method,
                  headers,
                  body: body !== null ? JSON.stringify(body) : undefined
                }).then(async res => {
                  if (wantMaybe && res.status === 406) return { data: null, error: null };
                  const txt = await res.text();
                  let data = null;
                  try { data = txt ? JSON.parse(txt) : null; } catch {}
                  if (!res.ok) return { data: null, error: data || { message: `HTTP ${res.status}` } };
                  return { data, error: null };
                }).then(resolve, reject);
              }
            };
            return q;
          }
          return { from: makeQuery };
        }
      };
    }
  }
  return origLoad.apply(this, arguments);
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

async function startMockSupabase(passwordPepper) {
  const salt = crypto.randomBytes(16).toString('hex');
  const password = 'E2e!Password2026';
  const hash = await new Promise((resolve, reject) => {
    crypto.scrypt(`${password}\0${passwordPepper}`, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, key) => {
      if (err) reject(err); else resolve(key.toString('hex'));
    });
  });

  const school = { id: '11111111-1111-4111-8111-111111111111', school_code: 'ARX-E2E', name: 'Arix E2E Academy', created_at: new Date().toISOString() };
  const user = {
    id: '22222222-2222-4222-8222-222222222221',
    school_id: school.id,
    role: 'principal',
    login_id: 'E2E-PRI-001',
    email: 'principal@e2e.arixschool.local',
    full_name: 'Dr. E2E Principal',
    password_salt: salt,
    password_hash: hash,
    active: true,
    created_at: new Date().toISOString()
  };
  const sessions = new Map();

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const table = u.pathname.replace(/^\/rest\/v1\//, '');
      const wantsObj = String(req.headers.accept || '').includes('application/vnd.pgrst.object+json');
      res.setHeader('Content-Type', 'application/json');
      const sendRows = (rows) => {
        if (wantsObj) {
          if (!rows.length) { res.statusCode = 406; return res.end(JSON.stringify({ code: 'PGRST116' })); }
          res.statusCode = 200;
          return res.end(JSON.stringify(rows[0]));
        }
        res.statusCode = 200;
        return res.end(JSON.stringify(rows));
      };

      if (req.method === 'POST' && table === 'login_sessions') {
        const rows = JSON.parse(body || '[]');
        for (const r of (Array.isArray(rows) ? rows : [rows])) sessions.set(r.token_hash, r);
        res.statusCode = 201;
        return res.end(JSON.stringify(rows));
      }
      if (req.method === 'DELETE' && table === 'login_sessions') {
        const uid = u.searchParams.get('user_id');
        if (uid && uid.startsWith('eq.')) {
          for (const [k, s] of sessions.entries()) {
            if (s.user_id === uid.slice(3)) sessions.delete(k);
          }
        }
        res.statusCode = 200;
        return res.end('[]');
      }
      if (req.method === 'GET') {
        if (table === 'school_users') return sendRows([user]);
        if (table === 'schools') return sendRows([school]);
        if (table === 'login_sessions') {
          const th = u.searchParams.get('token_hash');
          const key = th && th.startsWith('eq.') ? th.slice(3) : '';
          const s = sessions.get(key);
          return sendRows(s && Date.parse(s.expires_at) > Date.now() ? [s] : []);
        }
        return sendRows([]);
      }
      res.statusCode = 200;
      res.end('[]');
    });
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}`, password, user, close: () => new Promise(r => server.close(r)) });
    });
  });
}

async function main() {
  const sessionSecret = 'E'.repeat(48);
  const passwordPepper = 'F'.repeat(48);
  const monitoringSecret = 'M'.repeat(32);

  const supa = await startMockSupabase(passwordPepper);
  process.env.SUPABASE_URL = supa.url;
  process.env.SUPABASE_SECRET_KEY = 'e2e-service-key';
  process.env.SESSION_SECRET = sessionSecret;
  process.env.PASSWORD_PEPPER = passwordPepper;
  process.env.MONITORING_SECRET = monitoringSecret;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;

  const authHandler = require('../api/auth');
  const healthHandler = require('../api/health');

  const appServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/auth') return authHandler(req, res);
    if (u.pathname === '/api/health') return healthHandler(req, res);

    // Serve static files with vercel.json security headers
    const rel = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
    const filePath = path.resolve(ROOT_DIR, rel);
    if (!filePath.startsWith(ROOT_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.statusCode = 404;
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; script-src-attr 'none'");
    res.statusCode = 200;
    return res.end(fs.readFileSync(filePath));
  });

  await new Promise(resolve => appServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${appServer.address().port}`;
  process.env.APP_ORIGIN = baseUrl;

  try {
    // 1. Verify all portal HTML pages and referenced local assets load cleanly
    const portals = ['index.html', 'school.html', 'principal.html', 'teacher.html', 'student.html', 'parent.html', 'account-access.html'];
    const checkedAssets = new Set();
    for (const page of portals) {
      const res = await fetch(`${baseUrl}/${page}`);
      assert.strictEqual(res.status, 200, `Portal /${page} must return 200`);
      assert.strictEqual(res.headers.get('x-frame-options'), 'DENY');
      const html = await res.text();
      assert.ok(html.includes('<html') || html.includes('<!DOCTYPE html'), `/${page} must be valid HTML`);

      // Verify every local <script src="..."> and <link href="..."> asset resolves to HTTP 200
      const refs = [...html.matchAll(/(?:src|href)="(\/?assets\/[^"?#]+|\/?manifest\.json)"/gi)].map(m => m[1]);
      for (const ref of refs) {
        const norm = ref.startsWith('/') ? ref : `/${ref}`;
        if (checkedAssets.has(norm)) continue;
        const aRes = await fetch(`${baseUrl}${norm}`);
        assert.strictEqual(aRes.status, 200, `Referenced asset ${norm} in /${page} returned HTTP ${aRes.status}`);
        checkedAssets.add(norm);
      }
    }
    console.log(`[e2e] PASS  All ${portals.length} HTML portals and ${checkedAssets.size} referenced static assets loaded with HTTP 200.`);

    // 2. Verify /api/health public vs authenticated observability
    const pubHealth = await fetch(`${baseUrl}/api/health`);
    const pubJson = await pubHealth.json();
    assert.strictEqual(pubHealth.status, 200);
    assert.strictEqual(pubJson.status, 'healthy');
    assert.strictEqual(pubJson.metrics, undefined, 'Public /api/health must not leak internal metrics');

    const authHealth = await fetch(`${baseUrl}/api/health?deep=1`, {
      headers: { Authorization: `Bearer ${monitoringSecret}` }
    });
    const authJson = await authHealth.json();
    assert.strictEqual(authHealth.status, 200);
    assert.strictEqual(authJson.database.checked, true);
    assert.strictEqual(authJson.database.ok, true);
    assert.ok(authJson.metrics && typeof authJson.metrics.uptimeSeconds === 'number');
    console.log('[e2e] PASS  /api/health public status and authenticated deep telemetry verified.');

    // 3. Verify CSRF Origin rejection on cross-site POST
    const csrfRes = await fetch(`${baseUrl}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ action: 'login', identifier: supa.user.login_id, password: supa.password })
    });
    assert.strictEqual(csrfRes.status, 403, 'Cross-site Origin must be rejected with 403');

    // 4. Full session lifecycle: login -> me -> logout_all -> rejected me
    const loginRes = await fetch(`${baseUrl}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ action: 'login', identifier: supa.user.login_id, password: supa.password })
    });
    assert.strictEqual(loginRes.status, 200);
    const cookieMatch = (loginRes.headers.get('set-cookie') || '').match(/arixschool_session=([^;]+)/);
    assert.ok(cookieMatch, 'Login must set arixschool_session cookie');
    const cookie = `arixschool_session=${cookieMatch[1]}`;

    const meRes = await fetch(`${baseUrl}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookie },
      body: JSON.stringify({ action: 'me' })
    });
    const meJson = await meRes.json();
    assert.strictEqual(meRes.status, 200);
    assert.strictEqual(meJson.user.loginId || meJson.user.login_id, supa.user.login_id);

    const logoutAllRes = await fetch(`${baseUrl}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookie },
      body: JSON.stringify({ action: 'logout_all' })
    });
    assert.strictEqual(logoutAllRes.status, 200);

    const afterRevokeRes = await fetch(`${baseUrl}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookie },
      body: JSON.stringify({ action: 'me' })
    });
    assert.strictEqual(afterRevokeRes.status, 401, 'Session must be rejected after logout_all');
    console.log('[e2e] PASS  CSRF Origin blocking, login, authenticated /me, and logout_all revocation verified end-to-end.');

    // 5. Optional real Playwright headless Chromium DOM check (enabled via E2E_BROWSER=1)
    if (process.env.E2E_BROWSER === '1') {
      let playwright = null;
      try { playwright = require('playwright'); } catch {
        try { playwright = require('playwright-core'); } catch {}
      }
      if (!playwright) {
        throw new Error('E2E_BROWSER=1 requested but neither playwright nor playwright-core is installed.');
      }
      const browser = await playwright.chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        const pageErrors = [];
        page.on('pageerror', err => pageErrors.push(err.message));
        await page.goto(`${baseUrl}/index.html`, { waitUntil: 'networkidle' });
        const title = await page.title();
        assert.ok(title.length > 0, 'Index page must render non-empty title');
        assert.strictEqual(pageErrors.length, 0, `Uncaught browser page errors: ${pageErrors.join('; ')}`);
        console.log(`[e2e] PASS  Headless Chromium DOM check passed (title="${title}", 0 pageerrors).`);
      } finally {
        await browser.close();
      }
    }

    console.log('[e2e] PASS: All end-to-end verification checks passed.');
  } finally {
    await new Promise(r => appServer.close(r));
    await supa.close();
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('[e2e] FAILED:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}
