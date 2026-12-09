'use strict';
(function () {
  document.documentElement.classList.add('is-mobile-shell');
  document.addEventListener('DOMContentLoaded', () => {
    document.body && document.body.classList.add('has-mobile-shell');
  });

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

  function updateConnPill(state) {
    const dot = document.getElementById('mobile-conn-dot');
    if (!dot) return;
    dot.className = 'mobile-conn-dot ' + (state || 'online');
    dot.title = state === 'offline' ? 'Offline — drafts saved locally'
      : state === 'reconnecting' ? 'Reconnecting…'
      : state === 'slow' ? 'Slow connection'
      : 'Connected';
  }

  window.addEventListener('arix:connectivity', e => {
    updateConnPill(e?.detail?.state || 'online');
  });

  function installMobileShell(Arix) {
    Arix.navShell = function (params) {
      document.body && document.body.classList.add('has-mobile-shell');
      window._currentUser = params.user || {};
      window._currentSchool = params.school || {};
      window._currentRoleLabel = params.roleLabel || Arix.roleTitle(params.user?.role) || 'Workspace';

      const items = [...(params.items || [])];
      const u = window._currentUser;
      const s = window._currentSchool;
      const role = u.role || '';
      const initials = Arix.initials ? Arix.initials(u.fullName) : (u.fullName || 'A').slice(0, 1).toUpperCase();
      const roleLabel = window._currentRoleLabel;
      const hasNotif = Boolean(u && u.role);
      const connState = Arix.getConnectivityState ? Arix.getConnectivityState() : (navigator.onLine === false ? 'offline' : 'online');

      const bellBtn = hasNotif
        ? `<button type="button" class="icon-button notif-bell-btn mobile-bell-btn" id="arix-notif-bell" aria-label="Notifications">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="19" height="19"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
            <span class="notif-badge" id="arix-notif-badge" hidden>0</span>
          </button>`
        : '';

      const ic = k => (Arix.icon ? Arix.icon(k) : Arix.esc(k));
      const primaryTabs = items.filter(it => it.id !== 'settings').slice(0, 3);
      const isStaff = role === 'principal' || role === 'teacher';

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
                <span>${Arix.esc(s.school_code || 'Connected')}</span>
              </div>
            </div>
            <div class="nav-label">Quick Tools</div>
            <nav class="side-nav" style="margin-bottom:10px">
              <button type="button" class="nav-btn" data-mobile-v2="today"><span class="nav-icon">${ic("today")}</span><span class="nav-text">Today's Tasks</span></button>
              <button type="button" class="nav-btn" data-mobile-v2="create"><span class="nav-icon">＋</span><span class="nav-text">Quick Create</span></button>
              <button type="button" class="nav-btn" data-mobile-v2="search"><span class="nav-icon">${ic("search")}</span><span class="nav-text">Search &amp; Actions</span></button>
              ${isStaff ? `<button type="button" class="nav-btn" data-mobile-v2="attendance"><span class="nav-icon">${ic("attendance")}</span><span class="nav-text">Fast Attendance</span></button>` : ''}
              ${isStaff ? `<button type="button" class="nav-btn" data-mobile-v2="gradebook"><span class="nav-icon">${ic("classes")}</span><span class="nav-text">Marks &amp; Gradebook</span></button>` : ''}
              ${role === 'principal' ? `<button type="button" class="nav-btn" data-mobile-v2="approvals"><span class="nav-icon">${ic("attendance")}</span><span class="nav-text">Approvals</span></button>` : ''}
              <button type="button" class="nav-btn" data-mobile-v2="calendar"><span class="nav-icon">${ic("calendar")}</span><span class="nav-text">School Calendar</span></button>
            </nav>
            <div class="nav-label">Workspace</div>
            <nav class="side-nav">
              ${items.filter(it => it.id !== 'settings').map(item => `
                <button type="button" class="nav-btn ${item.id === params.active ? 'active' : ''}" data-nav="${Arix.esc(item.id)}">
                  <span class="nav-icon">${ic(item.icon || item.id)}</span>
                  <span class="nav-text">${Arix.esc(item.label)}</span>
                </button>
              `).join('')}
            </nav>
            <div class="drawer-foot">
              <button type="button" class="nav-btn ${params.active === 'settings' ? 'active' : ''}" data-nav="settings">
                <span class="nav-icon">${ic("settings")}</span>
                <span class="nav-text">Account &amp; Settings</span>
              </button>
            </div>
          </aside>

          <div class="main">
            <header class="main-top mobile-topbar">
              <button type="button" class="menu-toggle-btn" data-mobile-action="toggle" aria-label="Open menu">
                <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
              </button>
              <div class="mobile-top-brand">
                <div class="eyebrow"><span id="mobile-conn-dot" class="mobile-conn-dot ${Arix.esc(connState)}" title="Connection status"></span> ${Arix.esc(roleLabel)}</div>
                <div class="mobile-top-title">${Arix.esc(s.name || 'ArixSchool')}</div>
              </div>
              <div class="mobile-top-actions">
                <button type="button" class="mobile-icon-pill" data-mobile-v2="search" aria-label="Search school">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                </button>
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
            <button type="button" class="mnav-btn" data-mobile-v2="today">
              <span class="mnav-icon">${ic("today")}</span>
              <span class="mnav-label">Today</span>
            </button>
            ${primaryTabs.map(item => `
              <button type="button" class="mnav-btn ${item.id === params.active ? 'active' : ''}" data-nav="${Arix.esc(item.id)}">
                <span class="mnav-icon">${ic(item.icon || item.id)}</span>
                <span class="mnav-label">${Arix.esc(item.label)}</span>
              </button>
            `).join('')}
            <button type="button" class="mnav-btn" data-mobile-action="toggle" aria-label="More options">
              <span class="mnav-icon">${ic("menu")}</span>
              <span class="mnav-label">More</span>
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
    const connState = Arix.getConnectivityState ? Arix.getConnectivityState() : (navigator.onLine === false ? 'offline' : 'online');

    document.querySelectorAll('[data-nav]').forEach(b => b.classList.toggle('active', b.dataset.nav === 'settings'));

    pageView.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">ACCOUNT &amp; SETTINGS</div>
          <h1>Profile &amp; Workspace</h1>
          <p>Your account, connection status, and quick shortcuts.</p>
        </div>
      </div>
      <section class="card">
        <div class="credential-box">
          <div class="credential-row"><span>Full Name</span><strong>${Arix.esc(u.fullName || 'Account')}</strong></div>
          <div class="credential-row"><span>Role</span><strong>${Arix.esc(roleName)}</strong></div>
          <div class="credential-row"><span>Login ID</span><strong>${Arix.esc(u.loginId || '—')}</strong></div>
          <div class="credential-row"><span>School</span><strong>${Arix.esc(s.name || 'ArixSchool')}</strong></div>
          <div class="credential-row"><span>Connection</span><strong>${connState === 'offline' ? 'Offline (drafts protected)' : connState === 'slow' ? 'Connected (slow network)' : 'Connected'}</strong></div>
        </div>
      </section>
      <section class="card" style="margin-top:14px">
        <h3 style="margin-bottom:10px">Quick Shortcuts</h3>
        <div class="quick-hub">
          <button type="button" class="hub-tile" data-mobile-v2="today" style="text-align:left;cursor:pointer"><strong>Today's Tasks</strong><span>Live action queue</span></button>
          <button type="button" class="hub-tile" data-mobile-v2="prefs" style="text-align:left;cursor:pointer"><strong>Alert Settings</strong><span>Notifications &amp; digests</span></button>
          <a class="hub-tile" href="/enterprise.html"><strong>All Modules</strong><span>School operations hub</span></a>
          <a class="hub-tile" href="/account-access.html"><strong>Security</strong><span>Email &amp; sign-in access</span></a>
          <a class="hub-tile" href="/mschool.html?choose=1"><strong>Switch Role</strong><span>Change your role</span></a>
          <a class="hub-tile" href="/index.html?choose=1"><strong>Switch Device</strong><span>Desktop or mobile</span></a>
        </div>
      </section>
      <section class="card" style="margin-top:14px;display:grid;gap:10px">
        <button type="button" class="btn secondary" id="settings-signout-all-btn" style="width:100%">Sign out on all devices</button>
        <button type="button" class="btn danger" id="settings-signout-btn" style="width:100%">Sign out securely</button>
      </section>
    `;
    pageView.querySelector('#settings-signout-btn')?.addEventListener('click', () => Arix.signOut());
    pageView.querySelector('#settings-signout-all-btn')?.addEventListener('click', () => Arix.signOutAllDevices());
  }

  document.addEventListener('click', function (e) {
    const v2El = e.target.closest('[data-mobile-v2]');
    if (v2El) {
      closeMobileSidebar();
      const act = v2El.dataset.mobileV2;
      const V2 = window.ArixV2;
      if (!V2) return;
      if (act === 'today') V2.openTodayDashboard();
      else if (act === 'search') V2.openCommandCentre();
      else if (act === 'create') V2.openQuickCreate();
      else if (act === 'attendance') V2.openAttendance2();
      else if (act === 'gradebook') V2.openGradebook2();
      else if (act === 'approvals') V2.openApprovals();
      else if (act === 'calendar') V2.openUnifiedCalendar();
      else if (act === 'prefs') V2.openNotificationPrefs();
      return;
    }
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
