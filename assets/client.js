(function () {
  'use strict';
  const toastRoot = document.createElement('div');
  toastRoot.className = 'toast-wrap';
  document.addEventListener('DOMContentLoaded', () => {
    if (!toastRoot.isConnected) document.body.appendChild(toastRoot);
  });

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  async function request(url, action, data) {
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ action, ...(data || {}) })
      });
    } catch {
      throw new Error('Network connection failed. Check your internet connection and retry.');
    }
    let result = {};
    try { result = await response.json(); } catch {}
    if (!response.ok || result.ok === false) {
      const error = new Error(result.error || 'Request failed. Please retry.');
      error.status = response.status;
      error.code = result.code;
      throw error;
    }
    return result;
  }

  function api(action, data) { return request('/api/backend', action, data); }
  function auth(action, data) { return request('/api/auth', action, data); }
  function modules(action, data) { return request('/api/modules', action, data); }

  function toast(message, type) {
    if (!toastRoot.isConnected && document.body) document.body.appendChild(toastRoot);
    const node = document.createElement('div');
    node.className = 'toast ' + (type || '');
    node.textContent = String(message || '');
    toastRoot.appendChild(node);
    setTimeout(() => {
      node.style.opacity = '0';
      node.style.transform = 'translateY(8px)';
      setTimeout(() => node.remove(), 250);
    }, 3800);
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
        b.dataset.label = b.textContent;
        b.disabled = true;
        b.textContent = label || 'Please wait…';
      } else {
        b.disabled = false;
        b.textContent = b.dataset.label || 'Save';
        delete b.dataset.label;
      }
    });
  }

  function modal(title, body, buttons = '') {
    closeModal();
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.id = 'arix-modal';
    wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true"><div class="modal-title"><div><h2>${esc(title)}</h2></div><button type="button" class="icon-button" aria-label="Close" id="arix-modal-close">×</button></div>${body}${buttons}</div>`;
    document.body.appendChild(wrap);
    wrap.addEventListener('click', e => { if (e.target === wrap) closeModal(); });
    document.getElementById('arix-modal-close').addEventListener('click', closeModal);
    return wrap;
  }

  function closeModal() {
    document.getElementById('arix-modal')?.remove();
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
      if (/^[\u0000-\u0020]*[=+\-@]/.test(s)) s = "'" + s;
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

  function navShell({ school, user, items, active, roleLabel }) {
    const isFamily = user && (user.role === 'student' || user.role === 'parent');
    const bellBtn = isFamily
      ? `<button type="button" class="icon-button notif-bell-btn" id="arix-notif-bell" aria-label="Notifications" title="Notifications">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
          <span class="notif-badge" id="arix-notif-badge" hidden>0</span>
        </button>`
      : '';
    return `<div class="layout">
      <aside class="sidebar">
        <div class="brand" style="padding:4px 9px 7px"><div class="brand-mark">A</div><div>ArixSchool<small>School workspace</small></div></div>
        <div class="side-school"><div class="school-bubble">${esc((school?.name || 'A').slice(0, 1).toUpperCase())}</div><div><strong>${esc(school?.name || 'Your school')}</strong><span>${esc(school?.school_code || 'School ID pending')}</span></div></div>
        <div class="nav-label">Workspace</div>
        <nav class="side-nav" aria-label="Primary navigation">${items.map(item => `<button type="button" class="nav-btn ${item.id === active ? 'active' : ''}" data-nav="${esc(item.id)}"><span class="nav-icon">${item.icon}</span><span class="nav-text">${esc(item.label)}</span></button>`).join('')}</nav>
        <div class="sidebar-bottom">Private school workspace<br>Built for focused learning.</div>
      </aside>
      <div class="main">
        <div class="main-top">
          <div class="main-top-brand">
            <div class="eyebrow" style="margin:0 0 2px">${esc(roleLabel || roleTitle(user?.role) || 'Workspace')}</div>
            <div class="main-school-title">${esc(school?.name || 'ArixSchool')}</div>
          </div>
          <div class="user-chip">
            ${bellBtn}
            <div class="avatar">${esc(initials(user?.fullName))}</div>
            <div class="user-chip-meta"><strong>${esc(user?.fullName || 'Account')}</strong><span>${esc(roleTitle(user?.role))} · ${esc(user?.loginId || '')}</span></div>
            <button type="button" class="btn secondary small-btn" id="sign-out">Sign out</button>
          </div>
        </div>
        <main id="page-view" class="view"></main>
      </div>
      <nav class="mobile-bottom-nav" aria-label="Mobile navigation">${items.slice(0, 5).map(item => `<button type="button" class="mnav-btn ${item.id === active ? 'active' : ''}" data-nav="${esc(item.id)}"><span class="mnav-icon">${item.icon}</span><span class="mnav-label">${esc(item.label)}</span></button>`).join('')}</nav>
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

  async function signOut() {
    if (window.AndroidBridge && typeof window.AndroidBridge.onUserLogout === 'function') {
      try { window.AndroidBridge.onUserLogout(); } catch {}
    }
    try { await auth('logout', {}); } catch {}
    location.href = '/school.html';
  }

  // ---- Interconnected Notification Engine (Student & Parent) ----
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

  const CATEGORY_GROUPS = {
    all: null,
    attendance: ['present', 'absent', 'late', 'excused', 'attendance'],
    marks: ['marks', 'exam', 'report_card', 'remark', 'promotion'],
    studies: ['homework', 'timetable', 'resource', 'remedial', 'portfolio'],
    library: ['library'],
    fees: ['fees'],
    notices: ['notice', 'calendar', 'holiday', 'transport', 'certificate', 'document']
  };

  function categoryBadge(status) {
    const s = String(status || 'update').toLowerCase();
    if (['present', 'absent', 'late', 'excused', 'attendance'].includes(s)) return { label: s === 'attendance' ? 'Attendance' : s.toUpperCase(), cls: s === 'absent' ? 'absent' : s === 'late' ? 'late' : 'present' };
    if (['marks', 'exam', 'report_card', 'remark', 'promotion'].includes(s)) return { label: s.replace('_', ' '), cls: 'info' };
    if (['homework', 'timetable', 'resource', 'remedial', 'portfolio'].includes(s)) return { label: s, cls: 'info' };
    if (s === 'library') return { label: 'Library', cls: 'excused' };
    if (s === 'fees') return { label: 'Fees', cls: 'late' };
    return { label: s.replace('_', ' '), cls: 'info' };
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

  function bindBellButton() {
    const bell = document.getElementById('arix-notif-bell');
    if (bell && !bell.dataset.bound) {
      bell.dataset.bound = '1';
      bell.addEventListener('click', () => openNotifications());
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
    const jitter = Math.floor(Math.random() * 5000);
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

  async function initNotifications(role) {
    if (!['parent', 'student'].includes(role)) return;
    notifRole = role;
    bindBellButton();

    if ('serviceWorker' in navigator) {
      try { await navigator.serviceWorker.register('/sw.js'); } catch {}
    }
    if (window.AndroidBridge && typeof window.AndroidBridge.requestNotificationPermission === 'function') {
      try { window.AndroidBridge.requestNotificationPermission(role); } catch {}
    }
    if ('Notification' in window && Notification.permission === 'default') renderPermissionBanner(role);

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
        <strong style="display:block;color:#142033;font-size:13px">Enable Instant School Alerts</strong>
        <span class="small muted">Get notified for ${role === 'parent' ? "your child's" : 'your'} attendance, marks, homework, library, fees & notices.</span>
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
      const seenKey = 'arix_seen_notif_ids_v2';
      let seen = [];
      try { seen = JSON.parse(localStorage.getItem(seenKey) || '[]'); } catch { seen = []; }
      const seenSet = new Set(seen);

      const res = await api('check_notifications', { markRead: false });
      notifPollFailureCount = 0;
      bindBellButton();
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
      const targetUrl = notifRole === 'student' ? '/student.html' : '/parent.html';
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
      const allowed = CATEGORY_GROUPS[activeCat];
      const filtered = allowed ? allRows.filter(r => allowed.includes(String(r.status || '').toLowerCase())) : allRows;
      const unreadIds = allRows.filter(r => !r.is_read).map(r => r.id);
      const cats = [
        ['all', 'All'], ['attendance', 'Attendance'], ['marks', 'Marks & Exams'],
        ['studies', 'Studies'], ['library', 'Library'], ['fees', 'Fees'], ['notices', 'Notices']
      ];
      el.innerHTML = `
        <div class="notif-toolbar">
          <div class="notif-pills">${cats.map(([id, label]) => `<button type="button" class="pill-btn ${activeCat === id ? 'active' : ''}" data-ncat="${id}">${label}</button>`).join('')}</div>
          ${unreadIds.length ? `<button type="button" class="btn secondary small-btn" id="arix-mark-all-read">Mark all read (${unreadIds.length})</button>` : ''}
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
        }).join('')}</div>` : empty('No updates in this category', 'Updates for attendance, marks, studies, library, fees and notices will appear here automatically.')}`;

      el.querySelectorAll('[data-ncat]').forEach(btn => {
        btn.addEventListener('click', () => { activeCat = btn.dataset.ncat; paint(); });
      });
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
    modal('School Notifications', `<div id="arix-notif-modal-body"></div>`);
    renderNotificationsPanel('arix-notif-modal-body');
  }

  window.Arix = {
    api, auth, modules, toast, esc, initials, dateDisplay, timeAgo, today, percent,
    schoolLabel, roleTitle, setBusy, modal, closeModal, credentialModal, credentialExportModal,
    printHtml, downloadWord, empty, lineChart, barChart, parseCsv, downloadCsv, navShell,
    signOut, initNotifications, openNotifications, renderNotificationsPanel, updateNotificationBadge
  };
})();
