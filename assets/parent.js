'use strict';
(() => {
  const app = document.getElementById('app');
  let me = null, school = null, children = [];
  const esc = value => window.Arix?.esc ? Arix.esc(value) : String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const goRole = role => {
    location.href = role === 'principal' ? '/principal.html' : role === 'teacher' ? '/teacher.html' : role === 'student' ? '/student.html' : '/school.html';
  };

  async function init() {
    app.dataset.ready = 'loading';
    try {
      const x = await Arix.auth('me', {});
      if (x.user.role !== 'parent') { goRole(x.user.role); return; }
      me = x.user; school = x.school;
      await renderWorkspace();
    } catch (error) {
      if (me) {
        app.dataset.ready = '1';
        app.innerHTML = `<main class="auth-wrap"><section class="card auth-card"><div class="eyebrow">FAMILY ACCESS</div><h1>Could not finish loading</h1><p>${esc(error?.message || 'Please retry opening your family workspace.')}</p><div class="form-actions"><button class="btn" id="parent-retry">Try again</button><button class="btn secondary" id="parent-signout">Sign out</button></div></section></main>`;
        document.getElementById('parent-retry')?.addEventListener('click', () => renderWorkspace().catch(e => Arix.toast(e?.message || 'Retry failed.', 'error')));
        document.getElementById('parent-signout')?.addEventListener('click', Arix.signOut);
      } else {
        loginScreen(error?.status === 401 ? '' : error?.message || 'Could not open the family workspace.');
      }
    }
  }

  function loginScreen(notice = '') {
    app.dataset.ready = '1';
    app.innerHTML = `<header class="topbar"><a class="brand" href="${document.documentElement.classList.contains('is-mobile-shell')?'/mschool.html?choose=1':'/school.html?choose=1'}"><span class="brand-mark">A</span><span>ArixSchool<small>Parent &amp; family</small></span></a><a class="btn secondary small-btn" href="${document.documentElement.classList.contains('is-mobile-shell')?'/mschool.html?choose=1':'/school.html?choose=1'}">Switch role</a></header>
      <main class="auth-wrap"><section class="card auth-card" style="max-width:520px">
        <div class="eyebrow">FAMILY ACCESS</div>
        <h1 style="font-size:31px">One view for your family.</h1>
        <p>Sign in with the family ID and password provided by your school. Every linked child appears together, even across different grades.</p>
        ${notice ? `<div class="notice warning" style="margin-top:16px">${esc(notice)}</div>` : ''}
        <form id="family-login" style="margin-top:22px">
          <div class="field"><label for="family-id">Family ID</label><input id="family-id" name="identifier" required autocomplete="username" autocapitalize="characters" placeholder="ARX-PAR-…"></div>
          <div class="field" style="margin-top:14px"><label for="family-password">Password</label><input id="family-password" name="password" type="password" maxlength="128" required autocomplete="current-password" placeholder="Your family password"></div>
          <div class="form-actions"><button type="submit" class="btn">Open family workspace</button></div>
        </form>
        <p class="small muted" style="margin-top:16px"><a href="/account-access.html#email-login" style="color:var(--blue);font-weight:600">Sign in with email code</a> · Contact the school office for ID help.</p>
      </section></main>`;
    document.getElementById('family-login').onsubmit = async event => {
      event.preventDefault();
      const form = event.currentTarget;
      Arix.setBusy(form, true, 'Signing in…');
      try {
        await Arix.auth('login', { identifier: form.identifier.value.trim(), password: form.password.value });
        const x = await Arix.auth('me', {});
        if (x.user.role !== 'parent') { goRole(x.user.role); return; }
        me = x.user; school = x.school;
        await renderWorkspace();
      } catch (error) {
        Arix.toast(error.message || 'Sign-in failed. Please try again.', 'error');
      } finally {
        Arix.setBusy(form, false);
      }
    };
  }

  async function renderWorkspace() {
    app.dataset.ready = 'loading';
    const result = await Arix.api('dashboard', {});
    children = result.data?.children || [];
    const unread = result.data?.counts?.unreadNotifications || 0;
    app.innerHTML = `<header class="topbar">
        <a class="brand" href="${document.documentElement.classList.contains('is-mobile-shell')?'/mschool.html?choose=1':'/school.html?choose=1'}"><span class="brand-mark">A</span><span>ArixSchool<small>Parent &amp; family</small></span></a>
        <div class="view-actions">
          <button type="button" class="icon-button notif-bell-btn" id="arix-notif-bell" aria-label="Notifications" title="Notifications">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
            <span class="notif-badge" id="arix-notif-badge" ${unread > 0 ? '' : 'hidden'}>${unread > 99 ? '99+' : unread}</span>
          </button>
          <a class="btn secondary small-btn" href="/analytics.html">Analytics</a>
          <button type="button" class="btn secondary small-btn" id="family-sign-out">Sign out</button>
        </div>
      </header>
      <main class="view" style="max-width:1180px;margin:0 auto;padding:clamp(16px,3.5vw,38px)">
        <div class="view-head">
          <div>
            <div class="eyebrow">FAMILY OVERVIEW</div>
            <h1 style="margin-top:6px">Welcome, ${esc(me.fullName || 'family')}</h1>
            <p>${esc(school?.name || 'Your school')} · instant updates &amp; progress for every linked child.</p>
          </div>
          <div class="metric card" style="min-width:165px">
            <div class="metric-label">Linked children</div>
            <div class="metric-value">${children.length}</div>
            <div class="metric-foot">${unread ? `${unread} unread update${unread === 1 ? '' : 's'}` : 'All caught up'}</div>
          </div>
        </div>

        <div id="family-children" class="grid two" style="margin-top:18px">
          ${children.length ? children.map(childCard).join('') : Arix.empty('No children linked yet', 'Ask the school principal to connect your children to this family account.')}
        </div>

        <section class="card" style="margin-top:18px">
          <div class="card-head"><div><h3>Quick Family Hub</h3><p class="small">Everything relevant to your children in one tap</p></div></div>
          <div class="quick-hub">
            <a class="hub-tile" href="/academics.html?tab=homework"><strong>Homework</strong><span>Class assignments &amp; due dates</span></a>
            <a class="hub-tile" href="/timetable.html"><strong>Timetable</strong><span>Daily schedule &amp; updates</span></a>
            <a class="hub-tile" href="/fees.html"><strong>Fees &amp; Receipts</strong><span>Invoices &amp; confirmed payments</span></a>
            <a class="hub-tile" href="/librarian.html"><strong>Library</strong><span>Books issued &amp; returned</span></a>
            <a class="hub-tile" href="/communications.html"><strong>School Notices</strong><span>Announcements &amp; calendar</span></a>
            <a class="hub-tile" href="/documents.html"><strong>Report Cards</strong><span>Published reports &amp; certificates</span></a>
          </div>
        </section>

        <section class="card" style="margin-top:18px">
          <div class="card-head"><div><h3>Recent Family Updates</h3><p class="small">Attendance, marks, homework, library books, fees and school notices for your children.</p></div></div>
          <div id="family-notif-panel"></div>
        </section>
      </main>`;

    app.dataset.ready = '1';
    Arix.initNotifications('parent');
    Arix.renderNotificationsPanel('family-notif-panel');
    document.getElementById('family-sign-out').addEventListener('click', Arix.signOut);
    document.querySelectorAll('[data-family-report]').forEach(button => {
      button.addEventListener('click', () => {
        const child = children.find(c => c.id === button.dataset.familyReport);
        if (child && window.ArixReportCard) {
          ArixReportCard.openForSelf({ studentId: child.id, studentName: child.full_name, school, role: 'parent' });
        }
      });
    });
    document.querySelectorAll('[data-family-performance]').forEach(button => {
      button.addEventListener('click', () => {
        location.href = `/analytics.html?studentId=${encodeURIComponent(button.dataset.familyPerformance)}`;
      });
    });
  }

  function childCard(child) {
    const cls = child.class ? `${child.class.name}${child.class.section ? ` · ${child.class.section}` : ''}` : 'Class not assigned';
    const s = child.summary || {};
    const attText = s.attendanceRate != null ? `${s.attendanceRate}%` : '—';
    const avgText = s.averageScore != null ? `${s.averageScore}%` : '—';
    return `<section class="card family-child">
      <div class="row" style="align-items:center;gap:14px">
        <div class="avatar" style="width:52px;height:52px;font-size:18px">${esc(Arix.initials(child.full_name))}</div>
        <div style="min-width:0;flex:1">
          <h2 style="font-size:19px;margin-bottom:3px">${esc(child.full_name)}</h2>
          <p class="small">${esc(cls)}${child.profile?.roll_no ? ` · Roll ${esc(child.profile.roll_no)}` : ''}</p>
          <p class="tiny muted">Student ID · ${esc(child.login_id)}</p>
        </div>
      </div>
      <div class="child-stats">
        <div class="child-stat"><span>Attendance</span><strong>${esc(attText)}</strong></div>
        <div class="child-stat"><span>Avg Score</span><strong>${esc(avgText)}</strong></div>
        <div class="child-stat"><span>Library</span><strong>${esc(s.activeBooks ?? 0)} book${s.activeBooks === 1 ? '' : 's'}</strong></div>
        <div class="child-stat"><span>Open Fees</span><strong>${esc(s.openFees ?? 0)}</strong></div>
      </div>
      ${s.latestRemark ? `<div class="notice" style="margin-top:12px;font-size:12.5px"><strong>Latest teacher note:</strong> ${esc(s.latestRemark.note)}</div>` : ''}
      <div class="form-actions" style="margin-top:14px">
        <button type="button" class="btn" data-family-report="${esc(child.id)}">Official Report Card</button><button type="button" class="btn secondary" data-family-performance="${esc(child.id)}">View performance</button>
      </div>
    </section>`;
  }

  init().catch(error => {
    app.dataset.ready = '1';
    app.innerHTML = `<main class="auth-wrap"><section class="card auth-card"><h1>Family workspace unavailable</h1><p>${esc(error?.message || 'Please reload and try again.')}</p><button type="button" class="btn" id="parent-reload-btn">Try again</button></section></main>`;
    document.getElementById('parent-reload-btn')?.addEventListener('click', () => location.reload());
  });
})();
