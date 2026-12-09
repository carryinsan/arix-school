(function () {
  'use strict';
  const toastRoot = document.createElement('div');
  toastRoot.className = 'toast-wrap';
  toastRoot.setAttribute('aria-live', 'polite');
  toastRoot.setAttribute('aria-atomic', 'false');
  document.addEventListener('DOMContentLoaded', () => {
    if (!toastRoot.isConnected) document.body.appendChild(toastRoot);
  });

  const SAFE_RETRY_ACTIONS = new Set([
    'me', 'dashboard', 'records', 'list', 'bootstrap', 'workspace_bootstrap',
    'list_classes', 'list_students', 'list_teachers', 'list_notifications',
    'check_notifications', 'list_accounts', 'list_teacher_edit_permissions',
    'fee_list', 'fee_summary', 'library_books', 'library_loans',
    'attendance_period_list', 'revisions', 'report_card_data',
    'today_dashboard', 'global_search', 'student_profile_360',
    'approvals_queue', 'setup_wizard_status', 'rollover_preview',
    'gradebook_load', 'attendance_2_load', 'attendance_2_monthly_report',
    'unified_calendar', 'activity_history', 'export_school_backup', 'verify_school_backup'
  ]);
  const ALL_NOTIF_ROLES = new Set([
    'principal', 'teacher', 'student', 'parent',
    'librarian', 'accountant', 'transport_manager', 'hr_manager', 'admissions_officer', 'staff'
  ]);
  const ROLE_HOME_URL = {
    principal: '/principal.html',
    teacher: '/teacher.html',
    student: '/student.html',
    parent: '/parent.html',
    librarian: '/librarian.html',
    accountant: '/fees.html',
    transport_manager: '/transport.html',
    hr_manager: '/staff.html',
    admissions_officer: '/admissions.html',
    staff: '/operations.html'
  };
  let sessionRedirectScheduled = false;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  const inFlightWrites = new Map();
  const inFlightReads = new Map();
  const readCache = new Map();
  const READ_CACHE_TTL_MS = 8000;
  const READ_CACHE_MAX = 80;
  const NO_CACHE_READ_ACTIONS = new Set(['check_notifications', 'verify_school_backup', 'export_school_backup']);
  let connState = navigator.onLine === false ? 'offline' : 'online';

  function clearReadCache() {
    readCache.clear();
  }

  function safeKeyString(obj) {
    try { return JSON.stringify(obj || {}); } catch { return String(Date.now()); }
  }

  function getCachedRead(key) {
    const entry = readCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      readCache.delete(key);
      return null;
    }
    return entry.value;
  }

  function setCachedRead(key, value) {
    if (readCache.has(key)) readCache.delete(key);
    while (readCache.size >= READ_CACHE_MAX) {
      const oldest = readCache.keys().next().value;
      if (oldest === undefined) break;
      readCache.delete(oldest);
    }
    readCache.set(key, { value, expiresAt: Date.now() + READ_CACHE_TTL_MS });
  }

  window.addEventListener('online', () => emitConnectivity('online'));
  window.addEventListener('offline', () => emitConnectivity('offline'));

  function emitConnectivity(nextState, detail = '') {
    if (nextState === connState && !detail) return;
    connState = nextState;
    try {
      window.dispatchEvent(new CustomEvent('arix:connectivity', { detail: { state: nextState, detail } }));
    } catch {}
  }

  function adaptiveTimeoutMs() {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const eff = conn && conn.effectiveType ? String(conn.effectiveType) : '';
    if (eff === 'slow-2g' || eff === '2g') return 45000;
    if (eff === '3g') return 35000;
    return 26000;
  }

  function makeIdemKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  async function requestOnce(url, action, data) {
    let response;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), adaptiveTimeoutMs()) : null;
    const started = Date.now();
    try {
      response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ action, ...(data || {}) }),
        ...(controller ? { signal: controller.signal } : {})
      });
    } catch (err) {
      if (navigator.onLine === false) emitConnectivity('offline');
      else emitConnectivity('reconnecting');
      if (err && err.name === 'AbortError') {
        const e = new Error('The request took too long to respond. Please check your connection and retry.');
        e.transient = true;
        throw e;
      }
      const e = new Error('Network connection failed. Your local draft is safe — check your connection and retry.');
      e.transient = true;
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const elapsed = Date.now() - started;
    if (response.ok) {
      emitConnectivity(elapsed > 4500 ? 'slow' : 'online');
    }
    let result = {};
    try { result = await response.json(); } catch {}
    if (!response.ok || result.ok === false) {
      const error = new Error(result.error || 'Request failed. Please retry.');
      error.status = response.status;
      error.code = result.code;
      const raHeader = Number(response.headers && response.headers.get && response.headers.get('retry-after'));
      const raVal = Number.isFinite(raHeader) && raHeader > 0 ? raHeader : (Number(result.retryAfter) || 0);
      if (raVal > 0) error.retryAfter = Math.min(10, raVal);
      error.transient = response.status === 502 || response.status === 503 || response.status === 504 || response.status === 408 || response.status === 429;
      throw error;
    }
    return result;
  }

  async function request(url, action, data) {
    const act = String(action || '');
    const canRetry = SAFE_RETRY_ACTIONS.has(act);
    const payload = data ? { ...data } : {};

    const cacheableRead = canRetry && !NO_CACHE_READ_ACTIONS.has(act);
    const readKey = canRetry ? `${url}:${act}:${safeKeyString(data)}` : null;

    if (cacheableRead && readKey) {
      const cached = getCachedRead(readKey);
      if (cached) return cached;
    }
    if (readKey && inFlightReads.has(readKey)) {
      return inFlightReads.get(readKey);
    }

    // Duplicate-submission protection for write actions
    let writeLockKey = null;
    if (!canRetry) {
      clearReadCache();
      if (url !== '/api/auth') {
        if (!payload._idemKey) payload._idemKey = makeIdemKey();
        writeLockKey = `${url}:${act}:${safeKeyString(data)}`;
        if (inFlightWrites.has(writeLockKey)) {
          return inFlightWrites.get(writeLockKey);
        }
      }
    }

    const exec = async () => {
      try {
        const res = await requestOnce(url, act, payload);
        if (cacheableRead && readKey) setCachedRead(readKey, res);
        return res;
      } catch (err) {
        if (canRetry && err && err.transient && navigator.onLine !== false) {
          emitConnectivity('reconnecting');
          for (const baseMs of [650, 1500, 2800]) {
            const waitMs = err.retryAfter ? (err.retryAfter * 1000) : baseMs;
            const jitter = Math.floor(Math.random() * 250);
            await new Promise(r => setTimeout(r, waitMs + jitter));
            try {
              const out = await requestOnce(url, act, payload);
              emitConnectivity('online');
              if (cacheableRead && readKey) setCachedRead(readKey, out);
              return out;
            } catch (retryErr) {
              if (!retryErr || !retryErr.transient) throw retryErr;
              err = retryErr;
            }
          }
        }
        if (err && err.status === 401 && url !== '/api/auth' && !sessionRedirectScheduled) {
          clearReadCache();
          const path = String(location.pathname || '');
          if (!['/school.html', '/mschool.html', '/index.html', '/', '/account-access.html'].includes(path)) {
            sessionRedirectScheduled = true;
            toast('Your session has expired. Redirecting to sign in…', 'error');
            setTimeout(() => { location.href = '/school.html'; }, 1400);
          }
        }
        throw err;
      } finally {
        if (writeLockKey) inFlightWrites.delete(writeLockKey);
        if (readKey) inFlightReads.delete(readKey);
      }
    };

    const promise = exec();
    if (writeLockKey) inFlightWrites.set(writeLockKey, promise);
    if (readKey) inFlightReads.set(readKey, promise);
    return promise;
  }

  function api(action, data) { return request('/api/backend', action, data); }
  function auth(action, data) { return request('/api/auth', action, data); }
  function modules(action, data) { return request('/api/modules', action, data); }
  function v2(action, data) { return request('/api/v2', action, data); }

  function toast(message, type) {
    if (!toastRoot.isConnected && document.body) document.body.appendChild(toastRoot);
    const node = document.createElement('div');
    node.className = 'toast ' + (type || '');
    node.setAttribute('role', type === 'error' ? 'alert' : 'status');
    node.title = 'Click to dismiss';
    node.textContent = String(message || '');
    const dismiss = () => {
      node.style.opacity = '0';
      node.style.transform = 'translateY(8px)';
      setTimeout(() => node.remove(), 220);
    };
    node.addEventListener('click', dismiss);
    toastRoot.appendChild(node);
    setTimeout(dismiss, 4000);
  }

  function initials(name) {
    return String(name || 'A').trim().split(/\s+/).slice(0, 2).map(x => x[0] || '').join('').toUpperCase() || 'A';
  }

  function dateDisplay(value) {
    if (!value) return '—';
    const str = String(value);
    const d = new Date(str.length === 10 ? str + 'T12:00:00' : str);
    return Number.isNaN(d.getTime()) ? esc(str) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function timeAgo(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    const diff = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (diff < 60) return 'Just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
    return dateDisplay(value);
  }

  function today() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function percent(num, den) {
    return den ? Math.round((Number(num) / Number(den)) * 100) : 0;
  }

  function schoolLabel(school) {
    return school ? `${school.name} · ${school.school_code}` : 'ArixSchool';
  }

  function roleTitle(role) {
    const map = {
      principal: 'Principal',
      teacher: 'Teacher',
      student: 'Student',
      parent: 'Parent',
      accountant: 'Accountant',
      librarian: 'Librarian',
      admissions_officer: 'Admissions',
      transport_manager: 'Transport',
      hr_manager: 'HR',
      staff: 'Staff'
    };
    return map[String(role || '').toLowerCase()] || 'Member';
  }

  function setBusy(form, busy, label) {
    if (!form) return;
    form.querySelectorAll('button[type="submit"]').forEach(b => {
      if (busy) {
        if (!b.dataset.label) b.dataset.label = b.textContent;
        b.disabled = true;
        b.setAttribute('aria-busy', 'true');
        b.textContent = label || 'Please wait…';
      } else {
        b.disabled = false;
        b.removeAttribute('aria-busy');
        if (b.dataset.label) {
          b.textContent = b.dataset.label;
          delete b.dataset.label;
        }
      }
    });
  }

  let modalEscHandler = null;
  function modal(title, body, buttons = '') {
    closeModal();
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.id = 'arix-modal';
    wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="arix-modal-heading"><div class="modal-title"><div><h2 id="arix-modal-heading">${esc(title)}</h2></div><button type="button" class="icon-button" aria-label="Close" id="arix-modal-close">×</button></div>${body}${buttons}</div>`;
    document.body.appendChild(wrap);
    document.body.classList.add('modal-open');
    wrap.addEventListener('click', e => { if (e.target === wrap) closeModal(); });
    document.getElementById('arix-modal-close').addEventListener('click', closeModal);
    modalEscHandler = e => { if (e.key === 'Escape') closeModal(); };
    document.addEventListener('keydown', modalEscHandler);
    return wrap;
  }

  function closeModal() {
    document.getElementById('arix-modal')?.remove();
    document.body?.classList.remove('modal-open');
    if (modalEscHandler) {
      document.removeEventListener('keydown', modalEscHandler);
      modalEscHandler = null;
    }
  }

  function credentialModal(title, credentials, note) {
    const body = `<div class="notice success">${esc(note || 'Save these credentials securely now. The password is not shown again.')}</div><div class="credential-box"><div class="credential-row"><span>Login ID</span><strong>${esc(credentials.loginId)}</strong></div><div class="credential-row"><span>Temporary password</span><strong>${esc(credentials.password)}</strong></div></div><div class="form-actions"><button class="btn" type="button" id="copy-credentials">Copy credentials</button><button class="btn secondary" type="button" id="credential-done">Done</button></div>`;
    modal(title, body);
    document.getElementById('copy-credentials').onclick = async () => {
      try {
        await navigator.clipboard.writeText(`ArixSchool login ID: ${credentials.loginId}\nPassword: ${credentials.password}`);
        toast('Credentials copied. Store them safely.', 'success');
      } catch {
        toast('Clipboard access was blocked. Select and copy the credentials manually.', 'error');
      }
    };
    document.getElementById('credential-done').onclick = closeModal;
  }

  function empty(title, body) {
    return `<div class="empty"><strong>${esc(title)}</strong>${esc(body || 'Nothing to show yet.')}</div>`;
  }

  function lineChart(containerId, points, options = {}) {
    const el = typeof containerId === 'string' ? document.getElementById(containerId) : containerId;
    if (!el) return;
    const valid = (points || []).map(p => ({ label: String(p.label || ''), value: Number(p.value) })).filter(p => Number.isFinite(p.value));
    if (!valid.length) {
      el.innerHTML = empty('Your trend will appear here', 'Once attendance or marks are recorded, a trend line will appear here.');
      return;
    }
    const w = 680, h = 225, left = 36, right = 17, top = 18, bottom = 38, chartW = w - left - right, chartH = h - top - bottom;
    const minVal = options.min !== undefined ? options.min : Math.min(0, ...valid.map(p => p.value));
    const maxRaw = options.max !== undefined ? options.max : Math.max(100, ...valid.map(p => p.value));
    const maxVal = maxRaw === minVal ? minVal + 1 : maxRaw;
    const x = i => left + (valid.length === 1 ? chartW / 2 : i * chartW / (valid.length - 1));
    const y = v => top + chartH - (v - minVal) / (maxVal - minVal) * chartH;
    const grid = [0, 0.25, 0.5, 0.75, 1].map(t => {
      const yy = top + t * chartH;
      const v = maxVal - t * (maxVal - minVal);
      return `<line x1="${left}" y1="${yy}" x2="${w - right}" y2="${yy}" stroke="#edf0f6" stroke-width="1"/><text x="${left - 8}" y="${yy + 4}" text-anchor="end" fill="#94a0b2" font-size="10">${Math.round(v)}${options.suffix || ''}</text>`;
    }).join('');
    const coords = valid.map((p, i) => `${x(i)},${y(p.value)}`).join(' ');
    const dots = valid.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.value)}" r="4" fill="#315cf5" stroke="#fff" stroke-width="2"><title>${esc(p.label)}: ${p.value}${esc(options.suffix || '')}</title></circle>`).join('');
    const labels = valid.map((p, i) => {
      if (valid.length > 8 && i % Math.ceil(valid.length / 6) !== 0 && i !== valid.length - 1) return '';
      return `<text x="${x(i)}" y="${h - 14}" text-anchor="middle" fill="#8894a7" font-size="10">${esc(p.label.slice(0, 11))}</text>`;
    }).join('');
    el.innerHTML = `<svg class="svg-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Trend chart">${grid}<polyline points="${coords}" fill="none" stroke="#315cf5" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>${dots}${labels}</svg>`;
  }

  function barChart(containerId, points, options = {}) {
    const el = typeof containerId === 'string' ? document.getElementById(containerId) : containerId;
    if (!el) return;
    const valid = (points || []).map(p => ({ label: String(p.label || ''), value: Number(p.value) })).filter(p => Number.isFinite(p.value));
    if (!valid.length) {
      el.innerHTML = empty('No analytics yet', 'Data will appear when records are available.');
      return;
    }
    const w = 680, h = 230, left = 35, right = 16, top = 15, bottom = 50;
    const maxVal = Math.max(1, options.max || Math.ceil(Math.max(...valid.map(p => p.value)) / 10) * 10);
    const cw = (w - left - right) / valid.length;
    const base = h - bottom;
    const chartH = base - top;
    const bars = valid.map((p, i) => {
      const bh = Math.max(2, p.value / maxVal * chartH);
      const xx = left + i * cw + cw * 0.18;
      const ww = cw * 0.64;
      return `<rect x="${xx}" y="${base - bh}" width="${ww}" height="${bh}" rx="5" fill="#6380ff"><title>${esc(p.label)}: ${p.value}${esc(options.suffix || '')}</title></rect><text x="${xx + ww / 2}" y="${base + 17}" text-anchor="middle" fill="#8792a4" font-size="10">${esc(p.label.slice(0, 12))}</text><text x="${xx + ww / 2}" y="${base - bh - 6}" text-anchor="middle" fill="#42516a" font-size="10" font-weight="700">${Math.round(p.value)}${esc(options.suffix || '')}</text>`;
    }).join('');
    el.innerHTML = `<svg class="svg-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Bar chart"><line x1="${left}" y1="${base}" x2="${w - right}" y2="${base}" stroke="#e8edf5"/>${bars}</svg>`;
  }

  function parseCsv(text) {
    const input = String(text || '').replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let cell = '';
    let inQuotes = false;
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (inQuotes) {
        if (ch === '"') {
          if (input[i + 1] === '"') { cell += '"'; i++; }
          else inQuotes = false;
        } else {
          cell += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell.trim());
        cell = '';
      } else if (ch === '\r') {
        if (input[i + 1] === '\n') i++;
        row.push(cell.trim());
        if (row.some(v => v !== '')) rows.push(row);
        row = [];
        cell = '';
      } else if (ch === '\n') {
        row.push(cell.trim());
        if (row.some(v => v !== '')) rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
    if (cell !== '' || row.length) {
      row.push(cell.trim());
      if (row.some(v => v !== '')) rows.push(row);
    }
    if (rows.length < 2) return [];
    const headers = rows[0].map(h => h.toLowerCase().trim());
    return rows.slice(1).map(r => {
      const obj = {};
      headers.forEach((h, idx) => {
        if (!h || h === '__proto__' || h === 'constructor' || h === 'prototype') return;
        obj[h] = r[idx] !== undefined ? r[idx] : '';
      });
      return obj;
    });
  }

  function downloadCsv(filename, rows) {
    const csv = (rows || []).map(row => row.map(v => {
      let s = String(v == null ? '' : v);
      if (/^[\u0000-\u0020]*[=+\-@\t\r]/.test(s)) s = "'" + s;
      return `"${s.replace(/"/g, '""')}"`;
    }).join(',')).join('\r\n');
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const SVG_ICONS = {
    home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
    classes: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>',
    teachers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    students: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></svg>',
    records: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    analytics: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
    attendance: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>',
    bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>',
    notes: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
    today: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="16" height="16"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
    calendar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
    menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>'
  };

  function icon(key) {
    const map = {
      '⌂': 'home', overview: 'home',
      '▦': 'classes', classes: 'classes', assessments: 'records', results: 'records',
      '♙': 'teachers', teachers: 'teachers',
      '◉': 'students', students: 'students',
      '▤': 'records', records: 'records',
      '⌁': 'analytics', analytics: 'analytics',
      '✓': 'attendance', attendance: 'attendance',
      '🔔': 'bell', updates: 'bell',
      '✎': 'notes', remarks: 'notes',
      '☀': 'today', today: 'today',
      '🔍': 'search', search: 'search',
      '◷': 'calendar', calendar: 'calendar',
      '⚙': 'settings', settings: 'settings',
      '☰': 'menu', menu: 'menu'
    };
    const resolved = map[key] || key;
    return SVG_ICONS[resolved] || esc(key || '');
  }

  function navShell({ school, user, items, active, roleLabel }) {
    const hasNotif = Boolean(user && ALL_NOTIF_ROLES.has(String(user.role || '').toLowerCase()));
    const bellBtn = hasNotif
      ? `<button type="button" class="icon-button notif-bell-btn" id="arix-notif-bell" aria-label="Notifications" title="Notifications">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
          <span class="notif-badge" id="arix-notif-badge" hidden>0</span>
        </button>`
      : '';
    const jumpBtn = hasNotif
      ? `<button type="button" class="icon-button quick-jump-btn" id="arix-quick-jump-btn" aria-label="Quick Jump (Ctrl+K)" title="Quick Jump (Ctrl+K)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        </button>`
      : '';
    return `<div class="layout">
      <aside class="sidebar">
        <div class="brand" style="padding:4px 9px 7px"><div class="brand-mark">A</div><div>ArixSchool<small>School workspace</small></div></div>
        <div class="side-school"><div class="school-bubble">${esc((school?.name || 'A').slice(0, 1).toUpperCase())}</div><div><strong>${esc(school?.name || 'Your school')}</strong><span>${esc(school?.school_code || 'School ID pending')}</span></div></div>
        <div class="nav-label">Workspace</div>
        <nav class="side-nav" aria-label="Primary navigation">${items.map(item => `<button type="button" class="nav-btn ${item.id === active ? 'active' : ''}" data-nav="${esc(item.id)}"><span class="nav-icon">${icon(item.icon || item.id)}</span><span class="nav-text">${esc(item.label)}</span></button>`).join('')}</nav>
        <div class="sidebar-bottom">Private school workspace<br>Press <kbd>Ctrl</kbd>+<kbd>K</kbd> to jump anywhere.</div>
      </aside>
      <div class="main">
        <div class="main-top">
          <div class="main-top-brand">
            <div class="eyebrow" style="margin:0 0 2px">${esc(roleLabel || roleTitle(user?.role) || 'Workspace')}</div>
            <div class="main-school-title">${esc(school?.name || 'ArixSchool')}</div>
          </div>
          <div class="user-chip">
            ${jumpBtn}
            ${bellBtn}
            <div class="avatar">${esc(initials(user?.fullName))}</div>
            <div class="user-chip-meta"><strong>${esc(user?.fullName || 'Account')}</strong><span>${esc(roleTitle(user?.role))} · ${esc(user?.loginId || '')}</span></div>
            <button type="button" class="btn secondary small-btn" id="sign-out">Sign out</button>
          </div>
        </div>
        <main id="page-view" class="view"></main>
      </div>
      <nav class="mobile-bottom-nav" aria-label="Mobile navigation">${items.slice(0, 5).map(item => `<button type="button" class="mnav-btn ${item.id === active ? 'active' : ''}" data-nav="${esc(item.id)}"><span class="mnav-icon">${icon(item.icon || item.id)}</span><span class="mnav-label">${esc(item.label)}</span></button>`).join('')}</nav>
    </div>`;
  }

  function downloadBlob(filename, mime, content) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1200);
  }

  function printHtml(title, bodyHtml, extraCss = '', targetWindow = null) {
    const win = targetWindow || window.open('', '_blank');
    if (!win) { toast('Allow pop-ups to print or save this document as PDF.', 'error'); return false; }
    win.opener = null;
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>
      *{box-sizing:border-box}body{font:14px/1.45 Arial,sans-serif;color:#162235;margin:24px}h1,h2,h3,p{margin-top:0}.print-sheet{max-width:1000px;margin:0 auto}.brand{font-size:12px;letter-spacing:2px;font-weight:800;color:#315cf5}.muted{color:#64748b}.table{width:100%;border-collapse:collapse;margin:14px 0}.table th,.table td{border:1px solid #d7deeb;padding:7px 9px;text-align:left;vertical-align:top}.table th{background:#f2f5fb;font-size:11px;text-transform:uppercase;letter-spacing:.5px}.credential{border:1px solid #ccd5e5;border-radius:8px;padding:12px;page-break-inside:avoid;margin:0 0 12px}.credential strong{word-break:break-all}.signatures{display:flex;justify-content:space-between;gap:40px;margin-top:55px}.signatures div{border-top:1px solid #7b8798;padding-top:7px;width:42%;text-align:center}.page-break{page-break-after:always;break-after:page}@page{size:A4;margin:13mm}@media print{body{margin:0}.no-print{display:none!important}.print-sheet{max-width:none}}
      ${extraCss}
    </style></head><body>${bodyHtml}</body></html>`;
    win.document.open();
    win.document.write(html);
    win.document.close();
    const doPrint = () => { try { win.focus(); win.print(); } catch {} };
    if (win.document.readyState === 'complete') setTimeout(doPrint, 180);
    else win.onload = () => setTimeout(doPrint, 180);
    return true;
  }

  function downloadWord(filename, title, bodyHtml, extraCss = '') {
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>body{font-family:Arial,sans-serif;color:#162235}table{width:100%;border-collapse:collapse}td,th{border:1px solid #ccd5e5;padding:7px;text-align:left}th{background:#f2f5fb}${extraCss}</style></head><body>${bodyHtml}</body></html>`;
    downloadBlob(filename, 'application/msword;charset=utf-8', '\ufeff' + html);
  }

  function credentialExportModal(title, rows, note = 'Passwords are shown once. Deliver this sheet privately.') {
    const safeRows = rows || [];
    const tableRows = safeRows.map(r => `<tr><td>${esc(r.fullName || r.name)}</td><td>${esc(r.className || '')}</td><td>${esc(r.rollNo || '')}</td><td><strong>${esc(r.loginId)}</strong></td><td><strong>${esc(r.password)}</strong></td></tr>`).join('');
    const body = `<div class="notice warning">${esc(note)}</div><p class="small muted">${safeRows.length} credential slips. Store or distribute securely; do not post this sheet publicly.</p><div class="table-wrap"><table><thead><tr><th>Student</th><th>Class</th><th>Roll No.</th><th>Student ID</th><th>Temporary password</th></tr></thead><tbody>${tableRows}</tbody></table></div><div class="form-actions" style="margin-top:16px;flex-wrap:wrap"><button class="btn" type="button" id="credential-print">Print / Save PDF</button><button class="btn secondary" type="button" id="credential-csv">Download CSV</button><button class="btn secondary" type="button" id="credential-word">Download Word</button><button class="btn secondary" type="button" id="credential-close">Done</button></div>`;
    modal(title, body);
    const headings = ['Student name', 'Class', 'Roll No', 'Student ID', 'Temporary password'];
    const dataRows = safeRows.map(r => [r.fullName || r.name, r.className || '', r.rollNo || '', r.loginId, r.password]);
    const docBody = `<main class="print-sheet"><div class="brand">ARIXSCHOOL</div><h1>${esc(title)}</h1><p>${esc(note)}</p><table class="table"><thead><tr>${headings.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${dataRows.map(row => `<tr>${row.map(v => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table><p class="muted">Keep credentials private. Hand these credentials to each family privately. Do not post the sheet publicly or leave it unattended.</p></main>`;
    document.getElementById('credential-print').onclick = () => printHtml(title, docBody);
    document.getElementById('credential-csv').onclick = () => downloadCsv('arixschool-student-credentials.csv', [headings, ...dataRows]);
    document.getElementById('credential-word').onclick = () => downloadWord('arixschool-student-credentials.doc', title, docBody);
    document.getElementById('credential-close').onclick = closeModal;
  }

  function safeHref(url, fallback = '/school.html') {
    const s = String(url || '').trim();
    if (s.startsWith('/') && !s.startsWith('//')) return s;
    if (/^https:\/\//i.test(s)) return s;
    return fallback;
  }

  function clearAllLocalDrafts() {
    try {
      const toRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('arix_draft_') || k === 'arix_smart_ctx')) toRemove.push(k);
      }
      toRemove.forEach(k => localStorage.removeItem(k));
    } catch {}
  }

  async function signOut() {
    const role = notifRole || (window.ArixPrefs ? window.ArixPrefs.getRole() : '');
    const dev = window.ArixPrefs ? (window.ArixPrefs.getDevice() || (document.documentElement.classList.contains('is-mobile-shell') ? 'mobile' : 'desktop')) : 'desktop';
    clearAllLocalDrafts();
    if (window.AndroidBridge && typeof window.AndroidBridge.onUserLogout === 'function') {
      try { window.AndroidBridge.onUserLogout(); } catch {}
    }
    try { await auth('logout', {}); } catch {}
    if (window.ArixPrefs && role) location.href = window.ArixPrefs.urlFor(role, dev);
    else location.href = dev === 'mobile' ? '/mschool.html?choose=1' : '/school.html?choose=1';
  }

  async function signOutAllDevices() {
    if (!confirm('Sign out of ArixSchool on ALL phones, tablets and computers?')) return;
    try {
      await auth('logout_all', {});
      toast('Signed out from all devices.', 'success');
    } catch (e) {
      toast(e?.message || 'Could not revoke all sessions.', 'error');
      return;
    }
    if (window.AndroidBridge && typeof window.AndroidBridge.onUserLogout === 'function') {
      try { window.AndroidBridge.onUserLogout(); } catch {}
    }
    setTimeout(() => { location.href = (window.ArixPrefs && notifRole) ? window.ArixPrefs.urlFor(notifRole, window.ArixPrefs.getDevice() || 'desktop') : '/school.html?choose=1'; }, 500);
  }

  // ---- Role-Scoped Interconnected Notification Engine (All 10 Roles) ----
  let notifPoller = null;
  let notifInFlight = false;
  let notifLastActivity = Date.now();
  let notifListenersBound = false;
  let notifPollFailureCount = 0;
  let notifScheduledDelay = 0;
  let notifRole = null;
  let notifUnreadCount = 0;
  const NOTIF_ACTIVE_WINDOW_MS = 60_000;
  const NOTIF_ACTIVE_POLL_MS = 30_000;
  const NOTIF_IDLE_POLL_MS = 60_000;

  const FAMILY_CATEGORIES = [
    ['all', 'All', null],
    ['attendance', 'Attendance', ['present', 'absent', 'late', 'excused', 'attendance']],
    ['marks', 'Marks & Exams', ['marks', 'exam', 'report_card', 'remark', 'promotion']],
    ['studies', 'Studies', ['homework', 'timetable', 'resource', 'remedial', 'portfolio']],
    ['library', 'Library', ['library']],
    ['fees', 'Fees', ['fees']],
    ['notices', 'Notices', ['notice', 'calendar', 'holiday', 'transport', 'certificate', 'document', 'event']]
  ];

  const TEACHER_CATEGORIES = [
    ['all', 'All', null],
    ['classes', 'Classes & Schedule', ['class_task', 'schedule', 'timetable', 'substitution', 'report_card']],
    ['approvals', 'Leave & HR', ['approval', 'leave', 'hr', 'document']],
    ['messages', 'Messages', ['message', 'task']],
    ['notices', 'Notices & Events', ['notice', 'calendar', 'holiday', 'event', 'library']]
  ];

  const STAFF_CATEGORIES = [
    ['all', 'All', null],
    ['approvals', 'Approvals', ['approval', 'leave', 'admissions', 'report_card']],
    ['tasks', 'Tasks & Ops', ['task', 'class_task', 'schedule', 'timetable', 'transport', 'library', 'certificate', 'document', 'hr']],
    ['messages', 'Messages', ['message']],
    ['finance', 'Finance', ['finance', 'fees', 'expense']],
    ['incidents', 'Incidents', ['incident']],
    ['notices', 'Notices & Events', ['notice', 'calendar', 'holiday', 'event']]
  ];

  function categoriesForRole(role) {
    const r = String(role || '').toLowerCase();
    if (r === 'student' || r === 'parent') return FAMILY_CATEGORIES;
    if (r === 'teacher') return TEACHER_CATEGORIES;
    return STAFF_CATEGORIES;
  }

  function categoryBadge(status) {
    const s = String(status || 'update').toLowerCase();
    if (['present', 'absent', 'late', 'excused', 'attendance'].includes(s)) {
      return { label: s === 'attendance' ? 'Attendance' : s.toUpperCase(), cls: s === 'absent' ? 'absent' : s === 'late' ? 'late' : 'present' };
    }
    if (s === 'incident') return { label: 'Incident', cls: 'absent' };
    if (s === 'approval' || s === 'leave') return { label: s === 'leave' ? 'Leave' : 'Approval', cls: 'late' };
    if (s === 'finance' || s === 'expense' || s === 'fees') return { label: s === 'finance' ? 'Finance' : s === 'expense' ? 'Expense' : 'Fees', cls: 'late' };
    if (s === 'message') return { label: 'Message', cls: 'present' };
    if (s === 'class_task' || s === 'assignment' || s === 'permission') return { label: s === 'permission' ? 'Access' : 'Class Task', cls: 'present' };
    if (s === 'schedule' || s === 'substitution') return { label: s === 'substitution' ? 'Substitution' : 'Schedule', cls: 'late' };
    if (s === 'admissions' || s === 'admission') return { label: 'Admissions', cls: 'info' };
    if (s === 'task') return { label: 'Task', cls: 'present' };
    if (s === 'inventory') return { label: 'Inventory', cls: 'info' };
    if (s === 'transport') return { label: 'Transport', cls: 'info' };
    if (s === 'visitor') return { label: 'Visitor', cls: 'info' };
    if (s === 'hr') return { label: 'HR', cls: 'info' };
    if (s === 'document') return { label: 'Document', cls: 'info' };
    if (s === 'certificate') return { label: 'Certificate', cls: 'info' };
    if (s === 'library') return { label: 'Library', cls: 'excused' };
    if (['marks', 'exam', 'report_card', 'remark', 'promotion'].includes(s)) return { label: s.replace('_', ' '), cls: 'info' };
    if (['homework', 'timetable', 'resource', 'remedial', 'portfolio'].includes(s)) return { label: s, cls: 'info' };
    return { label: s.replace(/_/g, ' '), cls: 'info' };
  }

  function updateNotificationBadge(count) {
    notifUnreadCount = Math.max(0, Number(count) || 0);
    document.querySelectorAll('#arix-notif-badge, [data-notif-badge]').forEach(el => {
      if (notifUnreadCount > 0) {
        el.textContent = notifUnreadCount > 99 ? '99+' : String(notifUnreadCount);
        el.hidden = false;
      } else {
        el.textContent = '0';
        el.hidden = true;
      }
    });
  }

  function bindHeaderControls() {
    const bell = document.getElementById('arix-notif-bell');
    if (bell && !bell.dataset.bound) {
      bell.dataset.bound = '1';
      bell.addEventListener('click', () => openNotifications());
    }
    const jump = document.getElementById('arix-quick-jump-btn');
    if (jump && !jump.dataset.bound) {
      jump.dataset.bound = '1';
      jump.addEventListener('click', () => { if (window.ArixV2 && typeof window.ArixV2.openCommandCentre === 'function') window.ArixV2.openCommandCentre(); else openQuickJump(); });
    }
  }

  function notificationPollDelay() {
    const base = Date.now() - notifLastActivity < NOTIF_ACTIVE_WINDOW_MS ? NOTIF_ACTIVE_POLL_MS : NOTIF_IDLE_POLL_MS;
    return Math.min(300_000, base * (2 ** Math.min(notifPollFailureCount, 3)));
  }

  function scheduleNotificationPoll(delay = notificationPollDelay()) {
    if (notifPoller) clearTimeout(notifPoller);
    notifPoller = null;
    if (document.hidden) return;
    notifScheduledDelay = delay;
    const jitter = Math.floor(Math.random() * Math.max(5000, Math.round(delay * 0.2)));
    notifPoller = setTimeout(async () => {
      notifPoller = null;
      if (document.hidden) return;
      await pollNotificationsNow(false);
      scheduleNotificationPoll();
    }, delay + jitter);
  }

  function noteNotificationActivity() {
    notifLastActivity = Date.now();
    if (!document.hidden && !notifInFlight && notifPoller && notifScheduledDelay > NOTIF_ACTIVE_POLL_MS) {
      scheduleNotificationPoll(notificationPollDelay());
    }
  }

  function permissionCopyForRole(role) {
    const r = String(role || '').toLowerCase();
    if (r === 'parent') return "Get instant alerts for your child's attendance, marks, homework, library, fees and notices.";
    if (r === 'student') return 'Get instant alerts for your attendance, marks, homework, library, fees and notices.';
    if (r === 'teacher') return 'Get alerts only for your classes, substitutions, timetable changes, leave decisions and direct messages.';
    if (r === 'principal') return 'Get alerts for approvals, leave requests, expenses, safety incidents, admissions and direct messages.';
    return 'Get role-specific alerts only for tasks, approvals, schedules and messages relevant to your department.';
  }

  async function initNotifications(role) {
    const norm = String(role || '').toLowerCase();
    if (!ALL_NOTIF_ROLES.has(norm)) return;
    notifRole = norm;
    bindHeaderControls();

    if ('serviceWorker' in navigator) {
      try { await navigator.serviceWorker.register('/sw.js'); } catch {}
    }
    if (window.AndroidBridge && typeof window.AndroidBridge.requestNotificationPermission === 'function') {
      try { window.AndroidBridge.requestNotificationPermission(norm); } catch {}
    }
    if ('Notification' in window && Notification.permission === 'default') renderPermissionBanner(norm);

    if (!notifListenersBound) {
      notifListenersBound = true;
      for (const eventName of ['pointerdown', 'keydown', 'touchstart']) {
        window.addEventListener(eventName, noteNotificationActivity, { passive: true });
      }
      document.addEventListener('visibilitychange', async () => {
        if (document.hidden) {
          if (notifPoller) clearTimeout(notifPoller);
          notifPoller = null;
          return;
        }
        notifLastActivity = Date.now();
        await pollNotificationsNow(false);
        scheduleNotificationPoll();
      });
    }

    if (notifPoller) clearTimeout(notifPoller);
    notifPoller = null;
    if (!document.hidden) {
      await pollNotificationsNow(true);
      scheduleNotificationPoll();
    }
  }

  function renderPermissionBanner(role) {
    if (document.getElementById('arix-notif-banner')) return;
    if (sessionStorage.getItem('arix_notif_banner_dismissed') === '1') return;
    const banner = document.createElement('div');
    banner.id = 'arix-notif-banner';
    banner.className = 'notice notif-perm-banner';
    banner.innerHTML = `
      <div>
        <strong style="display:block;color:#142033;font-size:13px">Enable Role-Scoped School Alerts</strong>
        <span class="small muted">${esc(permissionCopyForRole(role))}</span>
      </div>
      <div style="display:flex;gap:6px;flex-shrink:0">
        <button type="button" class="btn small-btn" id="arix-enable-notif-btn">Allow</button>
        <button type="button" class="btn secondary small-btn" id="arix-dismiss-notif-btn" aria-label="Dismiss">Later</button>
      </div>`;
    document.body.appendChild(banner);
    document.getElementById('arix-dismiss-notif-btn').onclick = () => {
      sessionStorage.setItem('arix_notif_banner_dismissed', '1');
      banner.remove();
    };
    document.getElementById('arix-enable-notif-btn').onclick = async () => {
      try {
        const perm = await Notification.requestPermission();
        if (perm === 'granted') {
          toast('School notifications enabled!', 'success');
          banner.remove();
        } else {
          toast('Please allow notifications in your browser settings.', 'error');
        }
      } catch {}
    };
  }

  async function pollNotificationsNow(isInitialSync) {
    if (document.hidden || notifInFlight) return;
    notifInFlight = true;
    try {
      const seenKey = `arix_seen_notif_ids_v3_${notifRole || 'user'}`;
      let seen = [];
      try { seen = JSON.parse(localStorage.getItem(seenKey) || '[]'); } catch { seen = []; }
      const seenSet = new Set(seen);

      const res = await api('check_notifications', { markRead: false });
      notifPollFailureCount = 0;
      bindHeaderControls();
      updateNotificationBadge(res.unreadCount ?? (res.notifications || []).length);

      const items = [];
      for (const n of (res.notifications || [])) {
        items.push({ key: 'db-' + n.id, title: n.title, body: n.body });
      }
      for (const a of (res.liveAttendance || [])) {
        items.push({ key: a.id, title: a.title, body: a.body });
      }

      let updated = false;
      for (const item of items) {
        if (!seenSet.has(item.key)) {
          seenSet.add(item.key);
          updated = true;
          if (!isInitialSync) {
            triggerDeviceNotification(item.title, item.body, item.key);
          }
        }
      }
      if (updated) {
        try { localStorage.setItem(seenKey, JSON.stringify([...seenSet].slice(-250))); } catch {}
      }
    } catch {
      notifPollFailureCount = Math.min(notifPollFailureCount + 1, 3);
    } finally {
      notifInFlight = false;
    }
  }

  async function triggerDeviceNotification(title, body, tag) {
    toast(`${title}: ${body}`, 'success');
    if (window.AndroidBridge && typeof window.AndroidBridge.showNativeNotification === 'function') {
      try {
        window.AndroidBridge.showNativeNotification(title, body, tag);
        return;
      } catch {}
    }
    if ('Notification' in window && Notification.permission === 'granted') {
      const targetUrl = ROLE_HOME_URL[notifRole] || '/school.html';
      try {
        if ('serviceWorker' in navigator) {
          const reg = await navigator.serviceWorker.ready;
          if (reg && reg.active) {
            reg.active.postMessage({ type: 'SHOW_NOTIFICATION', payload: { title, body, tag, url: targetUrl } });
            return;
          }
        }
        new Notification(title, { body, tag });
      } catch {}
    }
  }

  async function renderNotificationsPanel(container) {
    const el = typeof container === 'string' ? document.getElementById(container) : container;
    if (!el) return;
    el.innerHTML = `<div class="muted small" style="padding:14px 0">Loading updates…</div>`;
    let allRows = [];
    let activeCat = 'all';
    let unreadOnly = false;
    const cats = categoriesForRole(notifRole);

    async function load() {
      try {
        const res = await api('list_notifications', { limit: 60 });
        allRows = res.notifications || [];
        updateNotificationBadge(res.unreadCount || 0);
        paint();
      } catch (e) {
        el.innerHTML = `<div class="notice error">${esc(e.message || 'Could not load notifications.')}</div>`;
      }
    }

    function paint() {
      const catEntry = cats.find(c => c[0] === activeCat) || cats[0];
      const allowed = catEntry[2];
      let filtered = allowed ? allRows.filter(r => allowed.includes(String(r.status || '').toLowerCase())) : allRows;
      if (unreadOnly) filtered = filtered.filter(r => !r.is_read);
      const unreadIds = allRows.filter(r => !r.is_read).map(r => r.id);
      const scopeHint = (notifRole === 'student' || notifRole === 'parent')
        ? 'Attendance, marks, studies, library, fees and school notices appear here automatically.'
        : 'Only important tasks, approvals, schedule changes and messages scoped to your role appear here.';

      el.innerHTML = `
        <div class="notif-toolbar">
          <div class="notif-pills">${cats.map(([id, label]) => `<button type="button" class="pill-btn ${activeCat === id ? 'active' : ''}" data-ncat="${id}">${esc(label)}</button>`).join('')}</div>
          <div class="notif-toolbar-actions">
            <button type="button" class="pill-btn ${unreadOnly ? 'active' : ''}" id="arix-notif-unread-toggle">Unread${unreadIds.length ? ` (${unreadIds.length})` : ''}</button>
            <button type="button" class="btn secondary small-btn" id="arix-notif-refresh">Refresh</button>
            ${unreadIds.length ? `<button type="button" class="btn secondary small-btn" id="arix-mark-all-read">Mark all read</button>` : ''}
          </div>
        </div>
        ${filtered.length ? `<div class="notif-list">${filtered.map(n => {
          const badge = categoryBadge(n.status);
          return `<div class="notif-item ${n.is_read ? 'read' : 'unread'}" data-nid="${esc(n.id)}">
            <div class="notif-item-head">
              <span class="badge ${badge.cls}">${esc(badge.label)}</span>
              <span class="small muted">${esc(timeAgo(n.created_at) || dateDisplay(n.attendance_date))}</span>
            </div>
            <div class="notif-item-title">${esc(n.title)}</div>
            <div class="notif-item-body">${esc(n.body)}</div>
          </div>`;
        }).join('')}</div>` : empty(unreadOnly ? 'All caught up' : 'No updates in this category', scopeHint)}`;

      el.querySelectorAll('[data-ncat]').forEach(btn => {
        btn.addEventListener('click', () => { activeCat = btn.dataset.ncat; paint(); });
      });
      el.querySelector('#arix-notif-unread-toggle')?.addEventListener('click', () => {
        unreadOnly = !unreadOnly;
        paint();
      });
      el.querySelector('#arix-notif-refresh')?.addEventListener('click', () => load());
      const markAll = el.querySelector('#arix-mark-all-read');
      if (markAll) {
        markAll.addEventListener('click', async () => {
          markAll.disabled = true;
          try {
            await api('mark_notifications_read', { all: true });
            allRows.forEach(r => { r.is_read = true; });
            updateNotificationBadge(0);
            paint();
          } catch (e) { toast(e.message, 'error'); markAll.disabled = false; }
        });
      }
      el.querySelectorAll('.notif-item.unread').forEach(card => {
        card.addEventListener('click', async () => {
          const id = card.dataset.nid;
          if (!id) return;
          card.classList.remove('unread');
          card.classList.add('read');
          const item = allRows.find(r => r.id === id);
          if (item) item.is_read = true;
          try {
            const r = await api('mark_notifications_read', { ids: [id] });
            updateNotificationBadge(r.unreadCount ?? allRows.filter(x => !x.is_read).length);
          } catch {}
        });
      });
    }

    await load();
  }

  function openNotifications() {
    const title = notifRole && !['student', 'parent'].includes(notifRole)
      ? `${roleTitle(notifRole)} Notifications`
      : 'School Notifications';
    modal(title, `<div id="arix-notif-modal-body"></div>`);
    renderNotificationsPanel('arix-notif-modal-body');
  }

  // ---- Quick Jump Command Palette (Ctrl+K / Cmd+K) ----
  function quickJumpLinksForRole(role) {
    const r = String(role || '').toLowerCase();
    const common = [
      { label: 'Notifications', sub: 'Open your role-scoped alerts and tasks', action: () => { closeModal(); openNotifications(); } },
      { label: 'Account & Email Security', sub: 'Manage email OTP & sign-in access', href: '/account-access.html' },
      { label: 'Sign Out All Devices', sub: 'Immediately revoke active sessions on every device', action: () => { closeModal(); signOutAllDevices(); } }
    ];
    if (r === 'principal') {
      return [
        { label: 'Principal Desk', sub: 'Overview, classes, teachers, students & report cards', href: '/principal.html' },
        { label: 'School Operations Hub', sub: 'All school modules & staff account access', href: '/enterprise.html' },
        { label: 'Fees & Payment Ledger', sub: 'Invoices, receipts and reconciliation', href: '/fees.html' },
        { label: 'Staff & HR', sub: 'Leave requests, HR records and documents', href: '/staff.html' },
        { label: 'Timetable & Substitutions', sub: 'Class schedules and coverage', href: '/timetable.html' },
        { label: 'Admissions', sub: 'Enquiries, applications and campaigns', href: '/admissions.html' },
        { label: 'Transport & Safety', sub: 'Routes, stops and transport incidents', href: '/transport.html' },
        { label: 'Library', sub: 'Book catalogue and circulation', href: '/librarian.html' },
        { label: 'Communications & Notices', sub: 'Circulars and internal staff messages', href: '/communications.html' },
        { label: 'Performance Analytics', sub: 'School-wide and student analytics studio', href: '/analytics.html' },
        { label: 'Admin & Security Controls', sub: 'Teacher edit permissions, parent links & bulk imports', href: '/admin.html' },
        ...common
      ];
    }
    if (r === 'teacher') {
      return [
        { label: 'Teacher Desk', sub: 'Attendance, assessments, remarks & report cards', href: '/teacher.html' },
        { label: 'Period Attendance', sub: 'Mark period-wise attendance', href: '/enterprise.html?module=attendance_periods' },
        { label: 'Timetable & Substitutions', sub: 'Your schedule and substitute duties', href: '/timetable.html' },
        { label: 'Homework & Resources', sub: 'Assignments and learning materials', href: '/enterprise.html?module=homework' },
        { label: 'Leave Requests', sub: 'Submit and track leave applications', href: '/enterprise.html?module=leave' },
        { label: 'Staff Messages', sub: 'Role-scoped internal messages', href: '/enterprise.html?module=messages' },
        { label: 'Performance Analytics', sub: 'Class and student analytics studio', href: '/analytics.html' },
        ...common
      ];
    }
    if (r === 'student' || r === 'parent') {
      return [
        { label: r === 'student' ? 'Student Portal' : 'Parent Portal', sub: 'Attendance, marks, report cards & updates', href: ROLE_HOME_URL[r] },
        { label: 'Fees & Receipts', sub: 'View fee status and payment history', href: '/fees.html' },
        ...common
      ];
    }
    return [
      { label: `${roleTitle(r)} Workspace`, sub: 'Your primary department portal', href: ROLE_HOME_URL[r] || '/enterprise.html' },
      { label: 'All School Operations', sub: 'Browse modules available to your role', href: '/enterprise.html' },
      { label: 'Leave Requests', sub: 'Submit and track your leave requests', href: '/enterprise.html?module=leave' },
      { label: 'Staff Messages', sub: 'Role-scoped internal messages', href: '/enterprise.html?module=messages' },
      ...common
    ];
  }

  function openQuickJump() {
    const links = quickJumpLinksForRole(notifRole);
    const body = `
      <div class="quick-jump-wrap">
        <input type="search" id="arix-qj-input" class="quick-jump-input" placeholder="Jump to a workspace, module or action…" autocomplete="off" aria-label="Quick jump search">
        <div id="arix-qj-list" class="quick-jump-list"></div>
      </div>`;
    modal('Quick Jump', body);
    const input = document.getElementById('arix-qj-input');
    const listEl = document.getElementById('arix-qj-list');

    let activeIdx = 0;
    let currentMatched = links;
    function activate(target) {
      if (!target) return;
      if (typeof target.action === 'function') target.action();
      else if (target.href) location.href = safeHref(target.href);
    }
    function syncHighlight() {
      listEl.querySelectorAll('[data-qj-idx]').forEach(btn => {
        const isSel = Number(btn.dataset.qjIdx) === activeIdx;
        btn.classList.toggle('qj-active', isSel);
        if (isSel) btn.scrollIntoView({ block: 'nearest' });
      });
    }
    function render(term = '') {
      const q = term.trim().toLowerCase();
      currentMatched = q ? links.filter(l => `${l.label} ${l.sub}`.toLowerCase().includes(q)) : links;
      activeIdx = 0;
      listEl.innerHTML = currentMatched.length
        ? currentMatched.map((item, idx) => `<button type="button" class="quick-jump-item ${idx === 0 ? 'qj-active' : ''}" data-qj-idx="${idx}"><strong>${esc(item.label)}</strong><span>${esc(item.sub)}</span></button>`).join('')
        : empty('No matching workspace', 'Try another keyword.');
      listEl.querySelectorAll('[data-qj-idx]').forEach(btn => {
        btn.addEventListener('click', () => activate(currentMatched[Number(btn.dataset.qjIdx)]));
      });
    }
    input.addEventListener('input', () => render(input.value));
    input.addEventListener('keydown', e => {
      if (!currentMatched.length) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); activeIdx = (activeIdx + 1) % currentMatched.length; syncHighlight(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); activeIdx = (activeIdx - 1 + currentMatched.length) % currentMatched.length; syncHighlight(); }
      else if (e.key === 'Enter') { e.preventDefault(); activate(currentMatched[activeIdx]); }
    });
    render('');
    setTimeout(() => input.focus(), 20);
  }

  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'k' && notifRole) {
      e.preventDefault();
      if (window.ArixV2 && typeof window.ArixV2.openCommandCentre === 'function') window.ArixV2.openCommandCentre(); else openQuickJump();
    }
  });

  // Production offline/online resilience indicator + service worker registration
  function syncOnlineBanner() {
    if (!document.body) return;
    const existing = document.getElementById('arix-offline-banner');
    if (navigator.onLine === false) {
      emitConnectivity('offline');
      if (!existing) {
        const bar = document.createElement('div');
        bar.id = 'arix-offline-banner';
        bar.className = 'offline-banner';
        bar.setAttribute('role', 'status');
        bar.innerHTML = '<span>You are offline. Unfinished drafts are saved safely on this device.</span> <button type="button" id="arix-retry-conn" style="margin-left:10px;padding:4px 12px;border-radius:999px;border:1px solid rgba(255,255,255,.5);background:rgba(255,255,255,.15);color:#fff;font-weight:700;cursor:pointer">Retry</button>';
        document.body.appendChild(bar);
        bar.querySelector('#arix-retry-conn')?.addEventListener('click', () => {
          if (navigator.onLine) { syncOnlineBanner(); location.reload(); }
          else toast('Still offline. Check Wi-Fi or mobile data.', 'error');
        });
      }
    } else {
      emitConnectivity('online');
      if (existing) {
        existing.remove();
        toast('Connection restored — you can save your work now.', 'success');
      }
    }
  }
  window.addEventListener('offline', syncOnlineBanner);
  window.addEventListener('online', syncOnlineBanner);
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    });
  }
  window.addEventListener('unhandledrejection', event => {
    const msg = event?.reason?.message;
    if (msg && /Network|timed out|Session/i.test(String(msg))) {
      event.preventDefault();
      toast(msg, 'error');
    }
  });
  document.addEventListener('DOMContentLoaded', () => { if (navigator.onLine === false) syncOnlineBanner(); });

  function safeSpreadsheetCell(val) {
    const s = String(val == null ? '' : val);
    return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
  }

  function downloadExcel(filename, sheetName, rows) {
    const safeSheet = String(sheetName || 'Data').replace(/[\\/?*\[\]:]/g, '').slice(0, 31) || 'Data';
    const xmlRows = (rows || []).map(row =>
      '<Row>' + (row || []).map(cell => {
        const isNum = typeof cell === 'number' && Number.isFinite(cell);
        const val = isNum ? String(cell) : esc(safeSpreadsheetCell(cell));
        return '<Cell><Data ss:Type="' + (isNum ? 'Number' : 'String') + '">' + val + '</Data></Cell>';
      }).join('') + '</Row>'
    ).join('');
    const xml = '<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?>' +
      '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">' +
      '<Worksheet ss:Name="' + esc(safeSheet) + '"><Table>' + xmlRows + '</Table></Worksheet></Workbook>';
    const fname = filename.endsWith('.xls') ? filename : filename.replace(/\.[^.]+$/, '') + '.xls';
    const blob = new Blob([xml], { type: 'application/vnd.ms-excel;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = fname;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
  }

  function undoToast(message, onUndo) {
    if (!toastRoot.isConnected && document.body) document.body.appendChild(toastRoot);
    const node = document.createElement('div');
    node.className = 'toast success';
    node.setAttribute('role', 'status');
    node.innerHTML = '<span>' + esc(message) + '</span> <button type="button" class="btn secondary small-btn" style="margin-left:10px;padding:3px 10px;min-height:26px">Undo</button>';
    let done = false;
    const dismiss = () => { if (done) return; done = true; node.remove(); };
    node.querySelector('button').addEventListener('click', async e => {
      e.stopPropagation();
      dismiss();
      try { await onUndo(); } catch (err) { toast(err?.message || 'Could not undo.', 'error'); }
    });
    toastRoot.appendChild(node);
    setTimeout(dismiss, 7500);
  }

  function rememberContext(key, value) {
    try {
      const ctx = JSON.parse(localStorage.getItem('arix_smart_ctx') || '{}');
      ctx[key] = value;
      localStorage.setItem('arix_smart_ctx', JSON.stringify(ctx));
    } catch {}
  }

  function getContext(key, fallback = '') {
    try {
      const ctx = JSON.parse(localStorage.getItem('arix_smart_ctx') || '{}');
      return ctx[key] !== undefined && ctx[key] !== null ? ctx[key] : fallback;
    } catch { return fallback; }
  }

  function saveDraft(key, data) {
    try { localStorage.setItem('arix_draft_' + key, JSON.stringify({ ts: Date.now(), data })); } catch {}
  }

  function loadDraft(key) {
    try {
      const raw = JSON.parse(localStorage.getItem('arix_draft_' + key) || 'null');
      if (!raw || Date.now() - raw.ts > 7 * 86400 * 1000) return null;
      return raw.data;
    } catch { return null; }
  }

  function clearDraft(key) {
    try { localStorage.removeItem('arix_draft_' + key); } catch {}
  }

  window.Arix = {
    api, auth, modules, v2, toast, undoToast, downloadExcel, rememberContext, getContext, saveDraft, loadDraft, clearDraft, getConnectivityState: () => connState, esc, initials, dateDisplay, timeAgo, today, percent,
    schoolLabel, roleTitle, setBusy, modal, closeModal, credentialModal, credentialExportModal,
    printHtml, downloadWord, empty, lineChart, barChart, parseCsv, downloadCsv, navShell,
    safeHref, signOut, signOutAllDevices, initNotifications, openNotifications, renderNotificationsPanel, updateNotificationBadge,
    openQuickJump, icon
  };
})();
