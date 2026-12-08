'use strict';
(function () {
  let _arix;
  Object.defineProperty(window, 'Arix', {
    configurable: true,
    enumerable: true,
    get() { return _arix; },
    set(val) {
      _arix = val;
      if (val && !val._mobileNavInstalled) {
        val._mobileNavInstalled = true;
        installMobileShell(val);
      }
    }
  });

  function installMobileShell(Arix) {
    Arix.navShell = function (params) {
      window._currentUser = params.user || {};
      window._currentSchool = params.school || {};
      window._currentRoleLabel = params.roleLabel || Arix.roleTitle(params.user?.role) || 'Workspace';

      const items = [...(params.items || [])];
      const u = window._currentUser;
      const s = window._currentSchool;
      const initials = Arix.initials ? Arix.initials(u.fullName) : (u.fullName || 'A').slice(0, 1).toUpperCase();
      const roleLabel = window._currentRoleLabel;
      const isFamily = u && (u.role === 'student' || u.role === 'parent');

      const bellBtn = isFamily
        ? `<button type="button" class="icon-button notif-bell-btn mobile-bell-btn" id="arix-notif-bell" aria-label="Notifications">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="19" height="19"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
            <span class="notif-badge" id="arix-notif-badge" hidden>0</span>
          </button>`
        : '';

      const primaryTabs = items.filter(it => it.id !== 'settings').slice(0, 4);

      return `
        <div class="layout mobile-layout">
          <div id="sidebar-backdrop" class="sidebar-backdrop" data-mobile-action="close"></div>
          <aside class="sidebar mobile-drawer" id="mobile-sidebar" aria-label="Workspace menu">
            <div class="drawer-head">
              <div class="brand">
                <span class="brand-mark">A</span>
                <div>ArixSchool<small>${Arix.esc(roleLabel)}</small></div>
              </div>
              <button type="button" class="drawer-close-btn" data-mobile-action="close" aria-label="Close menu">✕</button>
            </div>
            <div class="side-school">
              <div class="school-bubble">${Arix.esc((s.name || 'A').slice(0, 1).toUpperCase())}</div>
              <div class="school-meta">
                <strong>${Arix.esc(s.name || 'ArixSchool')}</strong>
                <span>${Arix.esc(s.school_code || 'ID Pending')}</span>
              </div>
            </div>
            <div class="nav-label">Workspace Menu</div>
            <nav class="side-nav">
              ${items.filter(it => it.id !== 'settings').map(item => `
                <button type="button" class="nav-btn ${item.id === params.active ? 'active' : ''}" data-nav="${Arix.esc(item.id)}">
                  <span class="nav-icon">${item.icon}</span>
                  <span class="nav-text">${Arix.esc(item.label)}</span>
                </button>
              `).join('')}
            </nav>
            <div class="drawer-foot">
              <button type="button" class="nav-btn ${params.active === 'settings' ? 'active' : ''}" data-nav="settings">
                <span class="nav-icon">⚙</span>
                <span class="nav-text">Account &amp; Settings</span>
              </button>
            </div>
          </aside>

          <div class="main">
            <header class="main-top mobile-topbar">
              <button type="button" class="menu-toggle-btn" data-mobile-action="toggle" aria-label="Open menu">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
              </button>
              <div class="mobile-top-brand">
                <div class="eyebrow">${Arix.esc(roleLabel)}</div>
                <div class="mobile-top-title">${Arix.esc(s.name || 'ArixSchool')}</div>
              </div>
              <div class="mobile-top-actions">
                ${bellBtn}
                <button type="button" class="mobile-avatar-btn" data-nav="settings" aria-label="Account and settings">
                  <div class="avatar">${Arix.esc(initials)}</div>
                </button>
              </div>
              <button type="button" id="sign-out" hidden aria-hidden="true"></button>
            </header>
            <main id="page-view" class="view"></main>
          </div>

          <nav class="mobile-bottom-nav" aria-label="Quick navigation">
            ${primaryTabs.map(item => `
              <button type="button" class="mnav-btn ${item.id === params.active ? 'active' : ''}" data-nav="${Arix.esc(item.id)}">
                <span class="mnav-icon">${item.icon}</span>
                <span class="mnav-label">${Arix.esc(item.label)}</span>
              </button>
            `).join('')}
            <button type="button" class="mnav-btn" data-mobile-action="toggle" aria-label="More options">
              <span class="mnav-icon">☰</span>
              <span class="mnav-label">Menu</span>
            </button>
          </nav>
        </div>
      `;
    };
  }

  function toggleMobileSidebar() {
    const sb = document.getElementById('mobile-sidebar');
    const bd = document.getElementById('sidebar-backdrop');
    if (sb) sb.classList.toggle('open');
    if (bd) bd.classList.toggle('open');
    document.body.classList.toggle('sidebar-locked', Boolean(sb && sb.classList.contains('open')));
  }

  function closeMobileSidebar() {
    const sb = document.getElementById('mobile-sidebar');
    const bd = document.getElementById('sidebar-backdrop');
    if (sb) sb.classList.remove('open');
    if (bd) bd.classList.remove('open');
    document.body.classList.remove('sidebar-locked');
  }

  function renderMobileSettings() {
    const pageView = document.getElementById('page-view');
    if (!pageView || !window.Arix) return;
    const u = window._currentUser || {};
    const s = window._currentSchool || {};
    const roleName = Arix.roleTitle ? Arix.roleTitle(u.role) : (u.role || 'Member');

    document.querySelectorAll('[data-nav]').forEach(b => b.classList.toggle('active', b.dataset.nav === 'settings'));

    pageView.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">ACCOUNT &amp; SETTINGS</div>
          <h1>Profile &amp; Workspace</h1>
          <p>Quick links and account details.</p>
        </div>
      </div>
      <section class="card">
        <div class="credential-box">
          <div class="credential-row"><span>Full Name</span><strong>${Arix.esc(u.fullName || 'Account')}</strong></div>
          <div class="credential-row"><span>Role</span><strong>${Arix.esc(roleName)}</strong></div>
          <div class="credential-row"><span>Login ID</span><strong>${Arix.esc(u.loginId || '—')}</strong></div>
          <div class="credential-row"><span>School</span><strong>${Arix.esc(s.name || 'ArixSchool')}</strong></div>
          <div class="credential-row"><span>School Code</span><strong>${Arix.esc(s.school_code || '—')}</strong></div>
        </div>
      </section>
      <section class="card" style="margin-top:14px">
        <h3 style="margin-bottom:10px">Quick Shortcuts</h3>
        <div class="quick-hub">
          <a class="hub-tile" href="/enterprise.html"><strong>School Hub</strong><span>All modules &amp; tools</span></a>
          <a class="hub-tile" href="/analytics.html"><strong>Analytics</strong><span>Performance studio</span></a>
          <a class="hub-tile" href="/account-access.html"><strong>Security</strong><span>Email &amp; sign-in access</span></a>
          <a class="hub-tile" href="/school.html"><strong>Switch Role</strong><span>Portal chooser</span></a>
        </div>
      </section>
      <section class="card" style="margin-top:14px">
        <button type="button" class="btn danger" id="settings-signout-btn" style="width:100%">Sign out securely</button>
      </section>
    `;
    const signBtn = document.getElementById('settings-signout-btn');
    if (signBtn) signBtn.addEventListener('click', () => Arix.signOut());
  }

  document.addEventListener('click', function (e) {
    const actionEl = e.target.closest('[data-mobile-action]');
    if (actionEl) {
      const act = actionEl.dataset.mobileAction;
      if (act === 'toggle') toggleMobileSidebar();
      else if (act === 'close') closeMobileSidebar();
      return;
    }
    const navBtn = e.target.closest('[data-nav]');
    if (!navBtn) return;
    closeMobileSidebar();
    if (navBtn.dataset.nav === 'settings') {
      e.preventDefault();
      e.stopImmediatePropagation();
      renderMobileSettings();
    }
  }, true);

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeMobileSidebar();
  });

  window.toggleMobileSidebar = toggleMobileSidebar;
  window.closeMobileSidebar = closeMobileSidebar;
  window.renderMobileSettings = renderMobileSettings;
})();
