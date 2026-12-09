'use strict';
window.setTimeout(function () {
  var app = document.getElementById('app');
  if (!app || app.dataset.ready === '1') return;
  var existing = document.getElementById('teacher-guard-banner');
  if (existing) return;
  var banner = document.createElement('div');
  banner.id = 'teacher-guard-banner';
  banner.className = 'notice warning';
  banner.style.cssText = 'max-width:480px;margin:16px auto;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap';
  banner.innerHTML = '<span>Still connecting to your school workspace…</span><button type="button" class="btn secondary small-btn" id="teacher-guard-reload">Retry</button>';
  app.appendChild(banner);
  var btn = document.getElementById('teacher-guard-reload');
  if (btn) btn.addEventListener('click', function () { window.location.reload(); });
}, 25000);
