'use strict';
(() => {
  if (window.ArixV2) return;

  const esc = v => window.Arix ? window.Arix.esc(v) : String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const todayStr = () => window.Arix ? window.Arix.today() : new Date().toISOString().slice(0, 10);
  const toast = (m, t) => window.Arix ? window.Arix.toast(m, t) : console.log(m);
  const v2 = (action, data) => window.Arix.v2(action, data);
  const modApi = (action, data) => window.Arix.modules(action, data);

  let sessionUser = null;
  let sessionSchool = null;
  let bootCache = null;
  let overlayEsc = null;

  async function ensureBoot() {
    if (bootCache) return bootCache;
    try {
      bootCache = await modApi('bootstrap', {});
      sessionUser = bootCache.user;
      sessionSchool = bootCache.school;
      return bootCache;
    } catch (err) {
      bootCache = null;
      throw err;
    }
  }

  function renderModalError(body, err, retryFn, fallbackText = 'Could not load this view.') {
    if (!body) return;
    const msg = (err && err.message) ? err.message : fallbackText;
    body.innerHTML = `<div class="v2-empty"><strong>Unable to load data</strong><p style="margin:8px 0 14px">${esc(msg)}</p>${retryFn ? '<button type="button" class="v2-pill-btn primary" id="v2-modal-retry">Try again</button>' : ''}</div>`;
    if (retryFn) {
      body.querySelector('#v2-modal-retry')?.addEventListener('click', () => {
        body.innerHTML = '<div class="v2-empty">Retrying…</div>';
        retryFn();
      });
    }
  }

  function closeOverlay() {
    document.getElementById('arix-v2-overlay')?.remove();
    if (overlayEsc) {
      document.removeEventListener('keydown', overlayEsc);
      overlayEsc = null;
    }
  }

  function openOverlay(title, subtitle, bodyHtml, compact = false) {
    closeOverlay();
    const wrap = document.createElement('div');
    wrap.id = 'arix-v2-overlay';
    wrap.className = 'v2-overlay';
    wrap.innerHTML = `
      <section class="v2-panel ${compact ? 'compact' : ''}" role="dialog" aria-modal="true" aria-labelledby="v2-modal-title">
        <header class="v2-panel-head">
          <div>
            <h2 id="v2-modal-title">${esc(title)}</h2>
            ${subtitle ? `<p>${esc(subtitle)}</p>` : ''}
          </div>
          <button type="button" class="v2-close-btn" id="v2-close-btn" aria-label="Close">×</button>
        </header>
        <div class="v2-panel-body" id="v2-panel-body">${bodyHtml}</div>
      </section>`;
    document.body.appendChild(wrap);
    wrap.querySelector('#v2-close-btn').addEventListener('click', closeOverlay);
    wrap.addEventListener('click', e => { if (e.target === wrap) closeOverlay(); });
    overlayEsc = e => { if (e.key === 'Escape') closeOverlay(); };
    document.addEventListener('keydown', overlayEsc);
    return wrap.querySelector('#v2-panel-body');
  }

  // ============================================================
  // 1. PERSONALISED TODAY DASHBOARD (Section 2.1)
  // ============================================================
  async function openTodayDashboard() {
    const body = openOverlay('Today Dashboard', 'Only live tasks that still need your attention appear here. Completed tasks disappear automatically.', '<div class="v2-empty">Loading live action queue…</div>');
    async function load() {
      try {
        const data = await v2('today_dashboard', {});
        renderTodayDashboard(body, data);
      } catch (e) {
        renderModalError(body, e, load, 'Could not load Today dashboard.');
      }
    }
    await load();
  }

  function renderTodayDashboard(body, data) {
    const role = data.role;
    if (role === 'principal') {
      body.innerHTML = `
        <div class="v2-toolbar">
          <span class="v2-badge info">${esc(data.dayName)}, ${esc(data.date)}</span>
          <button type="button" class="v2-pill-btn primary" id="v2-td-approvals">Central Approvals <span class="v2-badge warn">${data.pendingApprovals.length}</span></button>
          <button type="button" class="v2-pill-btn" id="v2-td-setup">Setup Wizard</button>
          <button type="button" class="v2-pill-btn" id="v2-td-rollover">Year Rollover</button>
          <button type="button" class="v2-pill-btn" id="v2-td-reminders">Run Smart Reminders</button>
        </div>
        <div class="v2-grid">
          <div class="v2-card">
            <div class="v2-card-head"><h3>Pending Approvals</h3><span class="v2-badge ${data.pendingApprovals.length ? 'warn' : 'ok'}">${data.pendingApprovals.length}</span></div>
            <div class="v2-list">${data.pendingApprovals.length ? data.pendingApprovals.slice(0, 6).map(a => `
              <div class="v2-row">
                <div><strong>${esc(a.title)}</strong><small>${esc(a.type)} · ${esc(a.detail)}</small></div>
                <button type="button" class="v2-pill-btn accent" data-open-approvals="1">Review</button>
              </div>`).join('') : '<div class="v2-empty">All approvals are up to date.</div>'}</div>
          </div>
          <div class="v2-card">
            <div class="v2-card-head"><h3>Incomplete Attendance Today</h3><span class="v2-badge ${data.incompleteAttendance.length ? 'warn' : 'ok'}">${data.incompleteAttendance.length}</span></div>
            <div class="v2-list">${data.incompleteAttendance.length ? data.incompleteAttendance.map(c => `
              <div class="v2-row">
                <div><strong>${esc(c.className)}</strong><small>${c.marked}/${c.total} marked today</small></div>
                <button type="button" class="v2-pill-btn primary" data-att-class="${esc(c.classId)}">Mark</button>
              </div>`).join('') : '<div class="v2-empty">Attendance completed for all classes today.</div>'}</div>
          </div>
          <div class="v2-card">
            <div class="v2-card-head"><h3>Assessments Awaiting Marks</h3><span class="v2-badge ${data.assessmentsAwaitingMarks.length ? 'warn' : 'ok'}">${data.assessmentsAwaitingMarks.length}</span></div>
            <div class="v2-list">${data.assessmentsAwaitingMarks.length ? data.assessmentsAwaitingMarks.slice(0, 6).map(a => `
              <div class="v2-row">
                <div><strong>${esc(a.title)}</strong><small>${esc(a.className)} · ${a.entered}/${a.total} marks</small></div>
                <button type="button" class="v2-pill-btn accent" data-gb-class="${esc(a.classId)}">Gradebook</button>
              </div>`).join('') : '<div class="v2-empty">All assessments have complete marks.</div>'}</div>
          </div>
          <div class="v2-card">
            <div class="v2-card-head"><h3>Students Needing Attention</h3><span class="v2-badge ${data.studentsAtRisk.length ? 'danger' : 'ok'}">${data.studentsAtRisk.length}</span></div>
            <div class="v2-list">${data.studentsAtRisk.length ? data.studentsAtRisk.slice(0, 6).map(s => `
              <div class="v2-row">
                <div><strong>${esc(s.name)}</strong><small>${esc(s.className)} · ${esc(s.reason)}</small></div>
                <button type="button" class="v2-pill-btn" data-stu-profile="${esc(s.studentId)}">Profile</button>
              </div>`).join('') : '<div class="v2-empty">No attendance or performance alerts.</div>'}</div>
          </div>
          <div class="v2-card">
            <div class="v2-card-head"><h3>Admissions &amp; Fees</h3><span class="v2-badge info">${data.admissionsAwaiting.length} adm</span></div>
            <div class="v2-list">
              <div class="v2-row"><div><strong>Outstanding Fee Invoices</strong><small>${data.outstandingFeesCount} invoice(s) · ₹${Number(data.outstandingFeesTotal || 0).toLocaleString('en-IN')}</small></div><a class="v2-pill-btn" href="/fees.html">Fees</a></div>
              ${data.admissionsAwaiting.slice(0, 4).map(a => `<div class="v2-row"><div><strong>${esc(a.applicant)}</strong><small>Applying: ${esc(a.grade || '—')} · ${esc(a.status)}</small></div><a class="v2-pill-btn" href="/admissions.html">Review</a></div>`).join('') || '<div class="v2-empty">No admissions awaiting review.</div>'}
            </div>
          </div>
          <div class="v2-card">
            <div class="v2-card-head"><h3>Expiring Documents &amp; Activity</h3><span class="v2-badge ${data.expiringDocs.length ? 'danger' : 'ok'}">${data.expiringDocs.length}</span></div>
            <div class="v2-list">
              ${data.expiringDocs.slice(0, 4).map(d => `<div class="v2-row"><div><strong>${esc(d.title)}</strong><small>${d.expired ? 'Expired' : 'Expires'} ${esc(d.expiryDate)}</small></div><a class="v2-pill-btn" href="/documents.html">Open</a></div>`).join('')}
              ${data.recentActivity.slice(0, 3).map(ev => `<div class="v2-row"><div><strong>${esc(String(ev.action || '').replaceAll('_', ' '))}</strong><small>${esc(ev.entity_type || '')} · ${new Date(ev.created_at).toLocaleString()}</small></div></div>`).join('')}
            </div>
          </div>
        </div>`;
      body.querySelector('#v2-td-approvals')?.addEventListener('click', openApprovals);
      body.querySelector('#v2-td-setup')?.addEventListener('click', openSetupWizard);
      body.querySelector('#v2-td-rollover')?.addEventListener('click', openRolloverAssistant);
      body.querySelector('#v2-td-reminders')?.addEventListener('click', async () => {
        try {
          const r = await v2('run_smart_reminders', {});
          toast(`Smart reminders complete: ${r.sentCount} new reminder(s) delivered.`, 'success');
        } catch (e) { toast(e.message, 'error'); }
      });
    } else if (role === 'teacher') {
      body.innerHTML = `
        <div class="v2-toolbar">
          <span class="v2-badge info">${esc(data.dayName)}, ${esc(data.date)}</span>
          <button type="button" class="v2-pill-btn primary" id="v2-td-att">Attendance 2.0</button>
          <button type="button" class="v2-pill-btn accent" id="v2-td-gb">Gradebook 2.0</button>
          <a class="v2-pill-btn" href="/enterprise.html?module=homework">Homework</a>
        </div>
        <div class="v2-grid">
          <div class="v2-card">
            <div class="v2-card-head"><h3>Today's Timetable</h3><span class="v2-badge info">${data.todaysTimetable.length}</span></div>
            <div class="v2-list">${data.todaysTimetable.length ? data.todaysTimetable.map(t => `
              <div class="v2-row">
                <div><strong>${esc(t.subject)} · ${esc(t.className)}</strong><small>${esc(t.startTime || '')}–${esc(t.endTime || '')}${t.room ? ' · Room ' + esc(t.room) : ''}</small></div>
                <button type="button" class="v2-pill-btn primary" data-att-class="${esc(t.classId)}">Attendance</button>
              </div>`).join('') : '<div class="v2-empty">No timetable entries scheduled for today.</div>'}</div>
          </div>
          <div class="v2-card">
            <div class="v2-card-head"><h3>Classes Requiring Attendance</h3><span class="v2-badge ${data.classesNeedingAttendance.length ? 'warn' : 'ok'}">${data.classesNeedingAttendance.length}</span></div>
            <div class="v2-list">${data.classesNeedingAttendance.length ? data.classesNeedingAttendance.map(c => `
              <div class="v2-row">
                <div><strong>${esc(c.className)}</strong><small>${c.marked}/${c.total} marked</small></div>
                <button type="button" class="v2-pill-btn primary" data-att-class="${esc(c.classId)}">Mark Now</button>
              </div>`).join('') : '<div class="v2-empty">All your classes have attendance marked today.</div>'}</div>
          </div>
          <div class="v2-card">
            <div class="v2-card-head"><h3>Assessments Awaiting Marks</h3><span class="v2-badge ${data.assessmentsAwaitingMarks.length ? 'warn' : 'ok'}">${data.assessmentsAwaitingMarks.length}</span></div>
            <div class="v2-list">${data.assessmentsAwaitingMarks.length ? data.assessmentsAwaitingMarks.map(a => `
              <div class="v2-row">
                <div><strong>${esc(a.title)}</strong><small>${esc(a.className)} · ${a.entered}/${a.total} entered</small></div>
                <button type="button" class="v2-pill-btn accent" data-gb-class="${esc(a.classId)}">Enter Marks</button>
              </div>`).join('') : '<div class="v2-empty">No pending marks to enter.</div>'}</div>
          </div>
          <div class="v2-card">
            <div class="v2-card-head"><h3>Homework Submissions to Review</h3><span class="v2-badge info">${data.homeworkReview.length}</span></div>
            <div class="v2-list">${data.homeworkReview.length ? data.homeworkReview.map(h => `
              <div class="v2-row">
                <div><strong>${esc(h.title)}</strong><small>${esc(h.studentName)} · ${esc(h.className)}</small></div>
                <a class="v2-pill-btn" href="/enterprise.html?module=homework_submissions">Review</a>
              </div>`).join('') : '<div class="v2-empty">No unreviewed homework submissions.</div>'}</div>
          </div>
          <div class="v2-card">
            <div class="v2-card-head"><h3>Students Requiring Follow-Up</h3><span class="v2-badge ${data.studentsNeedingAttention.length ? 'danger' : 'ok'}">${data.studentsNeedingAttention.length}</span></div>
            <div class="v2-list">${data.studentsNeedingAttention.length ? data.studentsNeedingAttention.map(s => `
              <div class="v2-row">
                <div><strong>${esc(s.name)}</strong><small>${esc(s.className)} · ${esc(s.reason)}</small></div>
                <button type="button" class="v2-pill-btn" data-stu-profile="${esc(s.studentId)}">Profile</button>
              </div>`).join('') : '<div class="v2-empty">No students currently flagged.</div>'}</div>
          </div>
          <div class="v2-card">
            <div class="v2-card-head"><h3>Substitutions &amp; Notices</h3><span class="v2-badge info">${data.upcomingSubstitutions.length + data.notices.length}</span></div>
            <div class="v2-list">
              ${data.upcomingSubstitutions.map(s => `<div class="v2-row"><div><strong>Sub: ${esc(s.subject)} (${esc(s.className)})</strong><small>${esc(s.date)} · ${esc(s.period)} · Sub: ${esc(s.substitute)}</small></div></div>`).join('')}
              ${data.notices.slice(0, 4).map(n => `<div class="v2-row"><div><strong>${esc(n.title)}</strong><small>${esc(n.body)}</small></div></div>`).join('')}
              ${!data.upcomingSubstitutions.length && !data.notices.length ? '<div class="v2-empty">No upcoming substitutions or notices.</div>' : ''}
            </div>
          </div>
        </div>`;
      body.querySelector('#v2-td-att')?.addEventListener('click', () => openAttendance2());
      body.querySelector('#v2-td-gb')?.addEventListener('click', () => openGradebook2());
    } else if (role === 'student' || role === 'parent') {
      const children = data.children || [];
      body.innerHTML = `
        <div class="v2-toolbar">
          <span class="v2-badge info">${esc(data.dayName)}, ${esc(data.date)}</span>
          ${role === 'parent' ? '<button type="button" class="v2-pill-btn primary" id="v2-td-parent-req">＋ Submit Parent Request</button>' : '<button type="button" class="v2-pill-btn primary" id="v2-td-stu-hw">Submit Homework</button>'}
          <button type="button" class="v2-pill-btn" id="v2-td-cal">School Calendar</button>
          <a class="v2-pill-btn" href="/fees.html">Fees &amp; Receipts</a>
        </div>
        ${children.length ? `<div class="v2-grid">${children.map(ch => `
          <div class="v2-card">
            <div class="v2-card-head">
              <h3>${esc(ch.fullName)} <small style="font-weight:500;color:#64748b">(${esc(ch.className)})</small></h3>
              <button type="button" class="v2-pill-btn accent" data-stu-profile="${esc(ch.studentId)}">Full Profile</button>
            </div>
            <div class="v2-tally">
              <span>Attendance: ${ch.attendancePercent != null ? ch.attendancePercent + '%' : '—'}</span>
              <span>Pending Homework: ${ch.pendingHomework.length}</span>
              <span>Outstanding Fees: ₹${Number(ch.outstandingFeesTotal || 0).toLocaleString('en-IN')}</span>
            </div>
            <div class="v2-list">
              ${ch.recentAbsences14d >= 2 ? `<div class="v2-row"><div><strong>Attendance Alert</strong><small>${ch.recentAbsences14d} absence(s) recorded in the last 14 days.</small></div><span class="v2-badge danger">Alert</span></div>` : ''}
              ${ch.pendingHomework.slice(0, 3).map(h => `<div class="v2-row"><div><strong>HW: ${esc(h.title)}</strong><small>${esc(h.subject || '')} · Due ${esc(h.dueDate || 'Soon')}</small></div>${role === 'student' ? `<button type="button" class="v2-pill-btn primary" data-submit-hw="${esc(h.id)}" data-hw-title="${esc(h.title)}" data-hw-class="${esc(ch.classId)}">Submit</button>` : '<span class="v2-badge warn">Due</span>'}</div>`).join('')}
              ${ch.upcomingExams.slice(0, 3).map(ex => `<div class="v2-row"><div><strong>Exam: ${esc(ex.title)}</strong><small>${esc(ex.date)} · Max ${esc(ex.maxMarks)}</small></div><span class="v2-badge info">Exam</span></div>`).join('')}
              ${ch.latestMarks.slice(0, 2).map(m => `<div class="v2-row"><div><strong>Mark: ${esc(m.title)}</strong><small>${esc(m.marks)} / ${esc(m.maxMarks || '—')}</small></div><span class="v2-badge ok">Result</span></div>`).join('')}
              ${!ch.pendingHomework.length && !ch.upcomingExams.length && !ch.latestMarks.length ? '<div class="v2-empty">All caught up for today!</div>' : ''}
            </div>
          </div>`).join('')}</div>` : '<div class="v2-empty">No linked student records found yet.</div>'}
        <div class="v2-card" style="margin-top:14px">
          <div class="v2-card-head"><h3>School Notices &amp; Upcoming Events</h3></div>
          <div class="v2-list">
            ${(data.notices || []).map(n => `<div class="v2-row"><div><strong>${esc(n.title)}</strong><small>${esc(n.body)}</small></div></div>`).join('')}
            ${(data.upcomingEvents || []).map(ev => `<div class="v2-row"><div><strong>${esc(ev.title)}</strong><small>${esc(ev.date)} · ${esc(ev.type)}</small></div></div>`).join('')}
            ${!(data.notices || []).length && !(data.upcomingEvents || []).length ? '<div class="v2-empty">No active notices or upcoming events.</div>' : ''}
          </div>
        </div>`;
      body.querySelector('#v2-td-parent-req')?.addEventListener('click', () => openParentRequestModal(children));
      body.querySelector('#v2-td-stu-hw')?.addEventListener('click', () => {
        const ch = children[0];
        if (ch && ch.pendingHomework[0]) openHomeworkSubmitModal(ch.pendingHomework[0].id, ch.pendingHomework[0].title, ch.classId);
        else location.href = '/enterprise.html?module=homework';
      });
      body.querySelector('#v2-td-cal')?.addEventListener('click', openUnifiedCalendar);
      body.querySelectorAll('[data-submit-hw]').forEach(btn => btn.addEventListener('click', () => openHomeworkSubmitModal(btn.dataset.submitHw, btn.dataset.hwTitle, btn.dataset.hwClass)));
    } else {
      body.innerHTML = `
        <div class="v2-grid">
          <div class="v2-card"><div class="v2-card-head"><h3>School Notices</h3></div><div class="v2-list">${(data.notices || []).map(n => `<div class="v2-row"><div><strong>${esc(n.title)}</strong><small>${esc(n.body)}</small></div></div>`).join('') || '<div class="v2-empty">No active notices.</div>'}</div></div>
          <div class="v2-card"><div class="v2-card-head"><h3>Upcoming Calendar</h3></div><div class="v2-list">${(data.upcomingEvents || []).map(ev => `<div class="v2-row"><div><strong>${esc(ev.title)}</strong><small>${esc(ev.date)} · ${esc(ev.type || '')}</small></div></div>`).join('') || '<div class="v2-empty">No upcoming events.</div>'}</div></div>
        </div>`;
    }

    body.querySelectorAll('[data-open-approvals]').forEach(b => b.addEventListener('click', openApprovals));
    body.querySelectorAll('[data-att-class]').forEach(b => b.addEventListener('click', () => openAttendance2(b.dataset.attClass)));
    body.querySelectorAll('[data-gb-class]').forEach(b => b.addEventListener('click', () => openGradebook2(b.dataset.gbClass)));
    body.querySelectorAll('[data-stu-profile]').forEach(b => b.addEventListener('click', () => openStudentProfile(b.dataset.stuProfile)));
  }

  // ============================================================
  // 2. UPGRADED CTRL+K GLOBAL SEARCH & QUICK ACTIONS (Section 2.2)
  // ============================================================
  function quickActionsForRole(role) {
    const acts = [
      { title: 'Open Today Dashboard', sub: 'Personalised action queue for today', run: openTodayDashboard },
      { title: 'Open Unified School Calendar', sub: 'Exams, holidays, homework, fees & events', run: openUnifiedCalendar },
      { title: 'Notification Preferences', sub: 'Control alert frequency & summaries', run: openNotificationPrefs }
    ];
    if (role === 'principal' || role === 'teacher') {
      acts.push(
        { title: 'Mark Attendance (Attendance 2.0)', sub: 'One-screen daily & period-wise roll call', run: () => openAttendance2() },
        { title: 'Open Advanced Gradebook 2.0', sub: 'Spreadsheet marks grid with Excel paste', run: () => openGradebook2() },
        { title: 'Create Homework Assignment', sub: 'Assign homework with deadlines & links', href: '/enterprise.html?module=homework' },
        { title: 'Publish School Notice', sub: 'Post a role-scoped announcement', href: '/communications.html' }
      );
    }
    if (role === 'principal') {
      acts.push(
        { title: 'Central Approvals Panel', sub: 'Approve leave, expenses, parent requests & report cards', run: openApprovals },
        { title: 'School Setup Wizard', sub: '10-step guided setup progress', run: openSetupWizard },
        { title: 'Academic Year Rollover Assistant', sub: 'Promote classes, graduate & roll over year', run: openRolloverAssistant },
        { title: 'Bulk Operations', sub: 'Move students, activate/deactivate accounts, publish report cards', run: openBulkOperations },
        { title: 'Common Import Centre', sub: 'Validate & import students, parents, staff, attendance, marks, fees or books', run: openImportCentre },
        { title: 'Certificate Studio (Auto-Number & PDF)', sub: 'Generate print-ready official student certificates', run: () => openCertificateGenerator() },
        { title: 'Activity History & Secure Backup', sub: 'View audit log or export school backup JSON', run: openActivityAndBackup }
      );
    }
    if (['principal', 'accountant'].includes(role)) {
      acts.push({ title: 'Fees & Bulk Class Invoices', sub: 'Create invoices, record payments & print receipts', href: '/fees.html' });
    }
    if (['principal', 'librarian'].includes(role)) {
      acts.push({ title: 'Library Barcode Issue / Return', sub: 'Fast book circulation, reservations & overdue list', href: '/librarian.html' });
    }
    if (role === 'parent') {
      acts.push({ title: 'Submit Parent Request', sub: 'Absence notice, leave, certificate, contact update or PTM', run: async () => { const d = await v2('today_dashboard', {}); openParentRequestModal(d.children || []); } });
    }
    return acts;
  }

  async function openCommandCentre() {
    await ensureBoot().catch(() => null);
    const role = sessionUser?.role || '';
    const actions = quickActionsForRole(role);
    const body = openOverlay('Command Centre', 'Search students, staff, classes, fees, library, notices — or run an authorised quick action.', `
      <input type="search" id="v2-cmd-input" class="v2-input" style="width:100%;font-size:15px;padding:11px 14px" placeholder="Search by name, ID, invoice, book, notice or action…" autocomplete="off">
      <div id="v2-cmd-results" style="margin-top:10px"></div>`, true);

    const input = body.querySelector('#v2-cmd-input');
    const out = body.querySelector('#v2-cmd-results');
    let timer = null;
    let activeIdx = 0;

    function syncCmdHighlight() {
      const items = [...out.querySelectorAll('.v2-cmd-item')];
      if (!items.length) return;
      activeIdx = Math.max(0, Math.min(activeIdx, items.length - 1));
      items.forEach((btn, i) => {
        btn.classList.toggle('active', i === activeIdx);
        if (i === activeIdx) btn.scrollIntoView({ block: 'nearest' });
      });
    }

    function paint(term, liveResults = []) {
      const q = term.trim().toLowerCase();
      const matchedActions = q ? actions.filter(a => `${a.title} ${a.sub}`.toLowerCase().includes(q)) : actions;
      let html = '';
      if (liveResults.length) {
        html += `<div class="v2-cmd-group"><div class="v2-cmd-group-title">Live School Records</div>${liveResults.map((r, i) => `
          <button type="button" class="v2-cmd-item" data-live-idx="${i}">
            <div><strong>${esc(r.title)}</strong><span>${esc(r.subtitle)}</span></div>
            <span class="v2-badge info">${esc(r.type.replaceAll('_', ' '))}</span>
          </button>`).join('')}</div>`;
      }
      if (matchedActions.length) {
        html += `<div class="v2-cmd-group"><div class="v2-cmd-group-title">Quick Actions</div>${matchedActions.map((a, i) => `
          <button type="button" class="v2-cmd-item" data-act-idx="${i}">
            <div><strong>${esc(a.title)}</strong><span>${esc(a.sub)}</span></div>
            <span class="v2-kbd">Action</span>
          </button>`).join('')}</div>`;
      }
      if (!html) html = '<div class="v2-empty">No matching records or actions.</div>';
      out.innerHTML = html;
      activeIdx = 0;
      syncCmdHighlight();
      out.querySelectorAll('[data-live-idx]').forEach(btn => btn.addEventListener('click', () => {
        const item = liveResults[Number(btn.dataset.liveIdx)];
        if (!item) return;
        if (item.action === 'open_student_profile') openStudentProfile(item.id);
        else if (item.href) location.href = window.Arix.safeHref(item.href);
      }));
      out.querySelectorAll('[data-act-idx]').forEach(btn => btn.addEventListener('click', () => {
        const a = matchedActions[Number(btn.dataset.actIdx)];
        if (!a) return;
        if (a.run) a.run();
        else if (a.href) location.href = window.Arix.safeHref(a.href);
      }));
    }

    input.addEventListener('keydown', e => {
      const items = [...out.querySelectorAll('.v2-cmd-item')];
      if (!items.length) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); activeIdx = (activeIdx + 1) % items.length; syncCmdHighlight(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); activeIdx = (activeIdx - 1 + items.length) % items.length; syncCmdHighlight(); }
      else if (e.key === 'Enter') { e.preventDefault(); items[activeIdx]?.click(); }
    });

    input.addEventListener('input', () => {
      const val = input.value.trim();
      paint(val, []);
      clearTimeout(timer);
      if (val.length >= 2) {
        timer = setTimeout(async () => {
          try {
            const r = await v2('global_search', { query: val });
            if (input.value.trim() === val) paint(val, r.results || []);
          } catch {}
        }, 240);
      }
    });
    paint('');
    setTimeout(() => input.focus(), 20);
  }

  // ============================================================
  // 3. UNIVERSAL QUICK-CREATE MENU (Section 2.3)
  // ============================================================
  async function openQuickCreate() {
    await ensureBoot().catch(() => null);
    const role = sessionUser?.role || '';
    const items = [];
    if (role === 'principal' || role === 'teacher') {
      items.push(
        { label: 'Mark Attendance', sub: 'Daily or period-wise roll call', run: () => openAttendance2() },
        { label: 'Enter Marks (Gradebook)', sub: 'Spreadsheet marks entry', run: () => openGradebook2() },
        { label: 'Create Homework', sub: 'Assign work to a class', href: '/enterprise.html?module=homework' },
        { label: 'Publish Notice', sub: 'School or class circular', href: '/communications.html' },
        { label: 'Add Calendar Event', sub: 'Exam, meeting or deadline', href: '/enterprise.html?module=calendar' },
        { label: 'Submit Leave Request', sub: 'Request staff leave', href: '/enterprise.html?module=leave' }
      );
    }
    if (role === 'principal' || role === 'accountant') {
      items.push({ label: 'Create Fee Invoice / Bulk Class Fees', sub: 'Single or full-class invoicing', href: '/fees.html' });
    }
    if (role === 'principal' || role === 'admissions_officer') {
      items.push(
        { label: 'New Admission Application', sub: 'Track applicant & enrol in 1 click', href: '/admissions.html' },
        { label: 'Generate Official Certificate', sub: 'Auto-numbered PDF certificate', run: () => openCertificateGenerator() }
      );
    }
    if (role === 'principal' || role === 'librarian') {
      items.push({ label: 'Issue / Return Library Book', sub: 'Barcode & quick student lookup', href: '/librarian.html' });
    }
    if (role === 'parent') {
      items.push({ label: 'Submit Parent Request', sub: 'Absence, leave, certificate, contact update or PTM', run: async () => { const d = await v2('today_dashboard', {}); openParentRequestModal(d.children || []); } });
    }
    if (role === 'student') {
      items.push({ label: 'Submit Homework', sub: 'Turn in text, link or worksheet', run: openTodayDashboard });
    }
    const body = openOverlay('Quick Create', 'Create records from anywhere — your recent class and academic year context carry forward.', `
      <div class="v2-list">${items.map((it, idx) => `
        <button type="button" class="v2-cmd-item" data-qc="${idx}">
          <div><strong>＋ ${esc(it.label)}</strong><span>${esc(it.sub)}</span></div>
          <span class="v2-kbd">Open</span>
        </button>`).join('') || '<div class="v2-empty">No create actions available for this role.</div>'}</div>`, true);
    body.querySelectorAll('[data-qc]').forEach(b => b.addEventListener('click', () => {
      const it = items[Number(b.dataset.qc)];
      if (it.run) it.run();
      else if (it.href) location.href = window.Arix.safeHref(it.href);
    }));
  }

  // ============================================================
  // 4. UNIFIED STUDENT 360 PROFILE (Section 2.4)
  // ============================================================
  async function openStudentProfile(studentId) {
    const body = openOverlay('Unified Student Profile', 'Complete live student record scoped strictly to your role.', '<div class="v2-empty">Loading student record…</div>');
    try {
      const d = await v2('student_profile_360', { studentId });
      const s = d.student;
      const role = sessionUser?.role || '';
      const tabs = [
        ['overview', 'Overview & Guardians'],
        ['academics', `Marks (${d.results.length}) & Remarks (${d.remarks.length})`],
        ['attendance', `Attendance (${d.attendance.percent != null ? d.attendance.percent + '%' : '—'})`],
        ['fees_lib', `Fees (${d.fees.length}) & Library (${d.library.length})`],
        ['docs', `Certificates (${d.certificates.length}) & Docs (${d.documents.length})`]
      ];
      if (role === 'principal') tabs.push(['incidents', `Restricted Incidents (${d.incidents.length})`]);

      let activeTab = 'overview';
      function paintTab() {
        let content = '';
        if (activeTab === 'overview') {
          content = `
            <div class="v2-grid">
              <div class="v2-card">
                <div class="v2-card-head"><h3>Personal &amp; Academic</h3></div>
                <div class="v2-list">
                  <div class="v2-row"><div><strong>${esc(s.fullName)}</strong><small>ID: ${esc(s.loginId)} · Class: ${esc(s.className)} · Roll: ${esc(s.rollNo || '—')}</small></div><span class="v2-badge ${s.active ? 'ok' : 'danger'}">${s.active ? 'Active' : 'Inactive'}</span></div>
                  <div class="v2-row"><div><strong>DOB / House</strong><small>${esc(s.dateOfBirth || '—')} · ${esc(s.house || '—')}</small></div></div>
                  <div class="v2-row"><div><strong>Contact</strong><small>${esc(s.mobile || '—')} · ${esc(s.address || '—')}</small></div></div>
                </div>
              </div>
              <div class="v2-card">
                <div class="v2-card-head"><h3>Parents &amp; Transport</h3></div>
                <div class="v2-list">
                  ${d.parents.map(p => `<div class="v2-row"><div><strong>${esc(p.full_name)}</strong><small>${esc(p.login_id)} · ${esc(p.email || 'No email')}</small></div></div>`).join('') || '<div class="v2-empty">No linked parent accounts.</div>'}
                  ${d.transport.map(t => `<div class="v2-row"><div><strong>Route: ${esc(t.data?.route_name || t.title)}</strong><small>Stop: ${esc(t.data?.stop_name || '—')} · Pickup: ${esc(t.data?.pickup_time || '—')}</small></div></div>`).join('')}
                </div>
              </div>
            </div>`;
        } else if (activeTab === 'academics') {
          content = `
            <div class="v2-table-wrap"><table class="v2-table"><thead><tr><th>Assessment</th><th>Date</th><th>Marks</th><th>%</th></tr></thead><tbody>
              ${d.results.map(r => `<tr><td>${esc(r.title)}</td><td>${esc(r.date || '—')}</td><td>${esc(r.marks)} / ${esc(r.maxMarks)}</td><td>${r.percent != null ? r.percent + '%' : '—'}</td></tr>`).join('') || '<tr><td colspan="4">No assessment scores recorded yet.</td></tr>'}
            </tbody></table></div>
            <h3 style="margin:16px 0 8px;font-size:15px">Teacher Remarks &amp; Follow-Ups</h3>
            <div class="v2-list">
              ${d.remarks.map(rm => `<div class="v2-row"><div><strong>${esc(rm.remark_text)}</strong><small>${new Date(rm.created_at).toLocaleDateString()}</small></div></div>`).join('')}
              ${d.followups.map(fu => {
                const st = fu.data?.followup_status || fu.status;
                const canRes = (role === 'principal' || role === 'teacher') && st !== 'resolved';
                return `<div class="v2-row"><div><strong>Follow-up (${esc(String(fu.data?.reason || '').replaceAll('_', ' '))}): ${esc(fu.data?.note || fu.title)}</strong><small>Status: ${esc(st)}${fu.data?.resolved_by ? ' · Resolved by ' + esc(fu.data.resolved_by) : ''}</small></div>${canRes ? `<button type="button" class="v2-pill-btn accent" data-resolve-fu="${esc(fu.id)}">Mark Resolved</button>` : `<span class="v2-badge ${st === 'resolved' ? 'ok' : 'warn'}">${esc(st)}</span>`}</div>`;
              }).join('')}
              ${!d.remarks.length && !d.followups.length ? '<div class="v2-empty">No remarks or follow-up notes.</div>' : ''}
            </div>`;
        } else if (activeTab === 'attendance') {
          content = `
            <div class="v2-tally">
              <span>Present: ${d.attendance.present}</span>
              <span>Absent: ${d.attendance.absent}</span>
              <span>Late: ${d.attendance.late}</span>
              <span>Excused: ${d.attendance.excused}</span>
              <span>Overall: ${d.attendance.percent != null ? d.attendance.percent + '%' : '—'}</span>
            </div>
            <div class="v2-table-wrap"><table class="v2-table"><thead><tr><th>Date</th><th>Status</th><th>Remarks</th></tr></thead><tbody>
              ${d.attendance.recent.map(a => `<tr><td>${esc(a.attendance_date)}</td><td><span class="v2-badge ${a.status === 'present' ? 'ok' : a.status === 'absent' ? 'danger' : 'warn'}">${esc(a.status)}</span></td><td>${esc(a.remarks || '—')}</td></tr>`).join('') || '<tr><td colspan="3">No attendance records yet.</td></tr>'}
            </tbody></table></div>`;
        } else if (activeTab === 'fees_lib') {
          content = `
            <h3 style="margin:0 0 8px;font-size:15px">Fee Invoices &amp; Receipts</h3>
            <div class="v2-table-wrap"><table class="v2-table"><thead><tr><th>Invoice</th><th>Category</th><th>Net</th><th>Paid</th><th>Due Date</th><th>Status</th><th>Receipt</th></tr></thead><tbody>
              ${d.fees.map(f => {
                const net = Math.max(0, Number(f.amount || 0) - Number(f.discount_amount || 0));
                return `<tr><td>${esc(f.invoice_no)}</td><td>${esc(f.fee_head)}</td><td>₹${net.toFixed(2)}</td><td>₹${Number(f.paid || 0).toFixed(2)}</td><td>${esc(f.due_date)}</td><td>${esc(f.status)}</td><td><button type="button" class="v2-pill-btn" data-print-receipt="${esc(f.id)}">Print</button></td></tr>`;
              }).join('') || '<tr><td colspan="7">No fee invoices.</td></tr>'}
            </tbody></table></div>
            <h3 style="margin:16px 0 8px;font-size:15px">Library Borrowing History</h3>
            <div class="v2-list">${d.library.map(l => `<div class="v2-row"><div><strong>${esc(l.book?.title || 'Book')}</strong><small>Issued: ${esc(String(l.issued_at || '').slice(0, 10))} · Due: ${esc(l.due_date)} · ${l.returned_at ? 'Returned ' + String(l.returned_at).slice(0, 10) : 'Currently out'}</small></div></div>`).join('') || '<div class="v2-empty">No library loans recorded.</div>'}</div>`;
        } else if (activeTab === 'docs') {
          content = `
            <div class="v2-list">
              ${d.certificates.map(c => `<div class="v2-row"><div><strong>${esc(c.data?.certificate_type || c.title)}</strong><small>No: ${esc(c.data?.certificate_number || '—')} · Issued: ${esc(c.data?.issue_date || '—')}</small></div><button type="button" class="v2-pill-btn accent" data-print-cert="${esc(c.id)}">Print PDF</button></div>`).join('')}
              ${d.documents.map(doc => `<div class="v2-row"><div><strong>${esc(doc.title)}</strong><small>${esc(doc.data?.document_type || '')} · Expires: ${esc(doc.data?.expiry_date || 'N/A')}</small></div>${doc.data?.file_url ? `<a class="v2-pill-btn" href="${esc(window.Arix.safeHref(doc.data.file_url, '#'))}" target="_blank" rel="noopener">Open</a>` : ''}</div>`).join('')}
              ${!d.certificates.length && !d.documents.length ? '<div class="v2-empty">No certificates or documents on file.</div>' : ''}
            </div>`;
        } else if (activeTab === 'incidents') {
          content = `<div class="v2-list">${d.incidents.map(inc => `<div class="v2-row"><div><strong>${esc(inc.title)} (${esc(inc.data?.category || '')})</strong><small>${esc(inc.data?.details || '')} · Action: ${esc(inc.data?.action_taken || '—')}</small></div></div>`).join('') || '<div class="v2-empty">No restricted incident records.</div>'}</div>`;
        }

        body.innerHTML = `
          <div class="v2-toolbar">
            <strong>${esc(s.fullName)}</strong> <span class="v2-badge info">${esc(s.className)}</span> <span class="v2-badge">${esc(s.loginId)}</span>
            ${role === 'principal' ? `<button type="button" class="v2-pill-btn" id="v2-p-edit-class">Change Class / Roll</button>` : ''}
            ${role === 'principal' || role === 'admissions_officer' ? `<button type="button" class="v2-pill-btn accent" id="v2-p-cert">Issue Certificate</button>` : ''}
            ${role === 'principal' || role === 'teacher' ? `<button type="button" class="v2-pill-btn" id="v2-p-followup">Add Follow-Up Note</button>` : ''}
          </div>
          <div class="v2-tabs">${tabs.map(([k, lbl]) => `<button type="button" class="v2-tab ${activeTab === k ? 'active' : ''}" data-ptab="${k}">${esc(lbl)}</button>`).join('')}</div>
          <div>${content}</div>`;

        body.querySelectorAll('[data-ptab]').forEach(btn => btn.addEventListener('click', () => { activeTab = btn.dataset.ptab; paintTab(); }));
        body.querySelector('#v2-p-edit-class')?.addEventListener('click', () => openQuickStudentEdit(s));
        body.querySelector('#v2-p-cert')?.addEventListener('click', () => openCertificateGenerator(s.id));
        body.querySelector('#v2-p-followup')?.addEventListener('click', () => openFollowupModal(s.id, s.fullName, s.classId));
        body.querySelectorAll('[data-resolve-fu]').forEach(btn => btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            await v2('resolve_followup', { id: btn.dataset.resolveFu });
            toast('Follow-up marked as resolved.', 'success');
            openStudentProfile(s.id);
          } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
        }));
        body.querySelectorAll('[data-print-receipt]').forEach(btn => btn.addEventListener('click', () => {
          const inv = d.fees.find(f => f.id === btn.dataset.printReceipt);
          if (inv) printFeeReceipt(inv, s);
        }));
        body.querySelectorAll('[data-print-cert]').forEach(btn => btn.addEventListener('click', () => {
          const cert = d.certificates.find(c => c.id === btn.dataset.printCert);
          if (cert) printOfficialCertificate({ schoolName: sessionSchool?.name || 'ArixSchool', studentName: s.fullName, className: s.className, rollNo: s.rollNo, loginId: s.loginId, certificateType: cert.data?.certificate_type || cert.title, certificateNumber: cert.data?.certificate_number || '', issueDate: cert.data?.issue_date || todayStr() });
        }));
      }
      paintTab();
    } catch (e) {
      body.innerHTML = `<div class="v2-empty">${esc(e.message || 'Could not load student profile.')}</div>`;
    }
  }

  function printFeeReceipt(inv, student) {
    const net = Math.max(0, Number(inv.amount || 0) - Number(inv.discount_amount || 0));
    const bal = Math.max(0, net - Number(inv.paid || 0));
    const html = `
      <main style="max-width:700px;margin:24px auto;font-family:Arial,sans-serif;color:#162235;border:1px solid #cbd5e1;padding:28px;border-radius:12px">
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #182338;padding-bottom:12px">
          <div><div style="font-size:12px;letter-spacing:2px;color:#52627a;font-weight:700">${esc(sessionSchool?.name || 'ARIXSCHOOL')}</div><h1 style="margin:4px 0 0;font-size:22px">Official Fee Receipt</h1></div>
          <div style="text-align:right"><strong>${esc(inv.invoice_no)}</strong><div style="font-size:12px;color:#52627a">Date: ${esc(todayStr())}</div></div>
        </div>
        <p style="margin-top:16px"><strong>Student:</strong> ${esc(student.fullName)} (${esc(student.loginId)}) · <strong>Class:</strong> ${esc(student.className || '—')}</p>
        <table style="width:100%;border-collapse:collapse;margin-top:14px">
          <tr><th style="text-align:left;border:1px solid #cbd5e1;padding:8px;background:#f8fafc">Fee Category</th><th style="text-align:right;border:1px solid #cbd5e1;padding:8px;background:#f8fafc">Amount (INR)</th></tr>
          <tr><td style="border:1px solid #cbd5e1;padding:8px">${esc(inv.fee_head)} (${esc(inv.academic_year || '')})</td><td style="text-align:right;border:1px solid #cbd5e1;padding:8px">₹${Number(inv.amount || 0).toFixed(2)}</td></tr>
          <tr><td style="border:1px solid #cbd5e1;padding:8px">Discount</td><td style="text-align:right;border:1px solid #cbd5e1;padding:8px">- ₹${Number(inv.discount_amount || 0).toFixed(2)}</td></tr>
          <tr><td style="border:1px solid #cbd5e1;padding:8px"><strong>Net Payable</strong></td><td style="text-align:right;border:1px solid #cbd5e1;padding:8px"><strong>₹${net.toFixed(2)}</strong></td></tr>
          <tr><td style="border:1px solid #cbd5e1;padding:8px">Confirmed Paid</td><td style="text-align:right;border:1px solid #cbd5e1;padding:8px">₹${Number(inv.paid || 0).toFixed(2)}</td></tr>
          <tr><td style="border:1px solid #cbd5e1;padding:8px"><strong>Balance Due</strong></td><td style="text-align:right;border:1px solid #cbd5e1;padding:8px"><strong>₹${bal.toFixed(2)}</strong></td></tr>
        </table>
        <p style="margin-top:20px;font-size:12px;color:#52627a">Generated by ArixSchool · Status: ${esc(inv.status)}</p>
      </main>`;
    window.Arix.printHtml(`Receipt ${inv.invoice_no}`, html);
  }

  // ============================================================
  // 5. ATTENDANCE 2.0 (Section 4)
  // ============================================================
  async function openAttendance2(initialClassId) {
    let boot;
    try { boot = await ensureBoot(); }
    catch (err) { toast(err?.message || 'Could not load class list. Please retry.', 'error'); return; }
    const classes = boot.classes || [];
    if (!classes.length) { toast('No classes assigned to your account yet.', 'error'); return; }
    let selectedClass = initialClassId || window.Arix.getContext('class_id', classes[0].id);
    if (!classes.some(c => c.id === selectedClass)) selectedClass = classes[0].id;
    let selectedDate = todayStr();
    let mode = 'daily';
    let periodLabel = 'Period 1';
    let roster = [];
    let alreadySaved = false;
    let isPastDate = false;
    let searchFilter = '';
    let activeRowIdx = 0;
    let draftRestored = false;

    const draftKey = () => `att2_${selectedClass}_${selectedDate}_${mode === 'period' ? periodLabel : 'daily'}`;
    function persistAttDraft() {
      window.Arix?.saveDraft?.(draftKey(), roster.map(r => ({ studentId: r.studentId, status: r.status, remarks: r.remarks })));
    }

    const body = openOverlay('Attendance', 'Tap P / A / L / E or use keyboard shortcuts (↑/↓ to move, P/A/L/E to mark). Auto-saved locally if offline.', '<div class="v2-empty">Loading class roster…</div>');

    const attKeyHandler = e => {
      if (!document.getElementById('arix-v2-overlay')) { document.removeEventListener('keydown', attKeyHandler); return; }
      const tag = (e.target && e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      const q = searchFilter.trim().toLowerCase();
      const visible = q ? roster.filter(r => `${r.fullName} ${r.rollNo} ${r.loginId}`.toLowerCase().includes(q)) : roster;
      if (!visible.length) return;
      const k = String(e.key || '').toLowerCase();
      if (k === 'arrowdown') { e.preventDefault(); activeRowIdx = Math.min(visible.length - 1, activeRowIdx + 1); paint(); }
      else if (k === 'arrowup') { e.preventDefault(); activeRowIdx = Math.max(0, activeRowIdx - 1); paint(); }
      else if (['p', 'a', 'l', 'e'].includes(k)) {
        e.preventDefault();
        const map = { p: 'present', a: 'absent', l: 'late', e: 'excused' };
        const row = visible[activeRowIdx];
        if (row) {
          row.status = map[k];
          persistAttDraft();
          if (activeRowIdx < visible.length - 1) activeRowIdx++;
          paint();
        }
      }
    };
    document.addEventListener('keydown', attKeyHandler);

    async function loadRoster() {
      window.Arix.rememberContext('class_id', selectedClass);
      try {
        const res = await v2('attendance_2_load', { classId: selectedClass, date: selectedDate, periodLabel: mode === 'period' ? periodLabel : undefined });
        roster = res.roster || [];
        alreadySaved = Boolean(res.alreadySaved);
        isPastDate = Boolean(res.isPastDate);
        activeRowIdx = 0;
        draftRestored = false;
        const savedDraft = window.Arix?.loadDraft?.(draftKey());
        if (Array.isArray(savedDraft) && savedDraft.length && !alreadySaved) {
          const dMap = new Map(savedDraft.map(x => [x.studentId, x]));
          let applied = 0;
          roster.forEach(r => {
            const d = dMap.get(r.studentId);
            if (d && d.status) { r.status = d.status; if (d.remarks) r.remarks = d.remarks; applied++; }
          });
          if (applied > 0) draftRestored = true;
        }
        paint();
      } catch (err) {
        renderModalError(body, err, loadRoster, 'Could not load class attendance roster.');
      }
    }

    function tallyCounts() {
      const c = { present: 0, absent: 0, late: 0, excused: 0, unmarked: 0 };
      for (const r of roster) {
        if (c[r.status] !== undefined) c[r.status]++;
        else c.unmarked++;
      }
      return c;
    }

    function paint() {
      const counts = tallyCounts();
      const q = searchFilter.trim().toLowerCase();
      const visible = q ? roster.filter(r => `${r.fullName} ${r.rollNo} ${r.loginId}`.toLowerCase().includes(q)) : roster;

      body.innerHTML = `
        <div class="v2-toolbar">
          <select id="v2-att-class" class="v2-select">${classes.map(c => `<option value="${esc(c.id)}" ${c.id === selectedClass ? 'selected' : ''}>${esc(c.name)}${c.section ? ' · ' + esc(c.section) : ''}</option>`).join('')}</select>
          <input type="date" id="v2-att-date" class="v2-input" value="${esc(selectedDate)}">
          <select id="v2-att-mode" class="v2-select"><option value="daily" ${mode === 'daily' ? 'selected' : ''}>Daily Attendance</option><option value="period" ${mode === 'period' ? 'selected' : ''}>Period-wise Attendance</option></select>
          ${mode === 'period' ? `<input type="text" id="v2-att-period" class="v2-input" style="max-width:130px" value="${esc(periodLabel)}" placeholder="Period 1">` : ''}
          <input type="search" id="v2-att-search" class="v2-input" placeholder="Search name or roll…" value="${esc(searchFilter)}">
        </div>
        <div class="v2-toolbar">
          <button type="button" class="v2-pill-btn primary" id="v2-att-all-p">✓ Mark All Present</button>
          <button type="button" class="v2-pill-btn" id="v2-att-copy-prev">Copy Previous Day</button>
          <button type="button" class="v2-pill-btn accent" id="v2-att-monthly">Monthly Report &amp; Calendar</button>
          <button type="button" class="v2-pill-btn" id="v2-att-export-csv">Export CSV</button>
          <button type="button" class="v2-pill-btn" id="v2-att-export-xls">Export Excel</button>
        </div>
        <div class="v2-tally">
          <span style="color:#16a34a">Present: ${counts.present}</span>
          <span style="color:#dc2626">Absent: ${counts.absent}</span>
          <span style="color:#d97706">Late: ${counts.late}</span>
          <span style="color:#2563eb">Excused: ${counts.excused}</span>
          <span style="color:#64748b">Unmarked: ${counts.unmarked}</span>
          ${alreadySaved ? '<span class="v2-badge ok">Previously Saved</span>' : ''}
        </div>
        ${isPastDate && alreadySaved ? `<div class="v2-toolbar"><input type="text" id="v2-att-reason" class="v2-input" style="width:100%" placeholder="Mandatory correction reason for editing past attendance…"></div>` : ''}
        ${draftRestored ? '<div class="v2-hint">Recovered your unsaved attendance draft from this device. Review and tap Save Attendance.</div>' : ''}
        <div class="v2-table-wrap"><table class="v2-table"><thead><tr><th>Roll</th><th>Student</th><th>Status (P / A / L / E)</th><th>Remarks</th></tr></thead><tbody>
          ${visible.map((r, idx) => `<tr class="${idx === activeRowIdx ? 'v2-att-row-active' : ''}" data-att-row="${idx}">
            <td>${esc(r.rollNo || '—')}</td>
            <td><button type="button" class="v2-pill-btn" style="border:0;padding:2px 4px;background:transparent" data-open-stu="${esc(r.studentId)}">${esc(r.fullName)}</button></td>
            <td><div class="v2-att-btns">
              ${['present', 'absent', 'late', 'excused'].map(st => `<button type="button" class="v2-att-btn ${r.status === st ? 'active-' + st : ''}" data-sid="${esc(r.studentId)}" data-st="${st}">${st[0].toUpperCase()}</button>`).join('')}
            </div></td>
            <td><input type="text" class="v2-input" style="min-height:32px;width:100%" data-rem="${esc(r.studentId)}" value="${esc(r.remarks || '')}" placeholder="Optional note"></td>
          </tr>`).join('') || '<tr><td colspan="4">No students in this class.</td></tr>'}
        </tbody></table></div>
        <div class="v2-toolbar" style="margin-top:14px;justify-content:flex-end">
          <button type="button" class="v2-pill-btn primary" id="v2-att-save" style="min-height:44px;padding:10px 22px;font-size:15px">Save Attendance (${roster.length} students)</button>
        </div>`;

      body.querySelector('#v2-att-class').addEventListener('change', e => { selectedClass = e.target.value; loadRoster(); });
      body.querySelector('#v2-att-date').addEventListener('change', e => { selectedDate = e.target.value; loadRoster(); });
      body.querySelector('#v2-att-mode').addEventListener('change', e => { mode = e.target.value; loadRoster(); });
      body.querySelector('#v2-att-period')?.addEventListener('change', e => { periodLabel = e.target.value.trim() || 'Period 1'; loadRoster(); });
      body.querySelector('#v2-att-search').addEventListener('input', e => { searchFilter = e.target.value; paint(); });
      body.querySelector('#v2-att-all-p').addEventListener('click', () => { roster.forEach(r => { r.status = 'present'; }); persistAttDraft(); paint(); });
      body.querySelectorAll('[data-att-row]').forEach(tr => tr.addEventListener('click', () => { activeRowIdx = Number(tr.dataset.attRow); }));
      body.querySelector('#v2-att-copy-prev').addEventListener('click', async () => {
        const d = new Date(`${selectedDate}T12:00:00Z`);
        d.setUTCDate(d.getUTCDate() - 1);
        const prev = d.toISOString().slice(0, 10);
        try {
          const res = await v2('attendance_2_load', { classId: selectedClass, date: prev, periodLabel: mode === 'period' ? periodLabel : undefined });
          const map = new Map((res.roster || []).map(x => [x.studentId, x.status]));
          let copied = 0;
          roster.forEach(r => { if (map.get(r.studentId)) { r.status = map.get(r.studentId); copied++; } });
          toast(copied ? `Copied ${copied} statuses from ${prev}. Review and click Save.` : `No attendance found on ${prev}.`, copied ? 'success' : '');
          paint();
        } catch (e) { toast(e.message, 'error'); }
      });
      body.querySelector('#v2-att-monthly').addEventListener('click', () => openMonthlyAttendanceReport(selectedClass, selectedDate.slice(0, 7)));
      body.querySelector('#v2-att-export-csv').addEventListener('click', () => {
        window.Arix.downloadCsv(`attendance-${selectedDate}.csv`, [['Roll', 'Student', 'Status', 'Remarks'], ...roster.map(r => [r.rollNo, r.fullName, r.status || 'unmarked', r.remarks])]);
      });
      body.querySelector('#v2-att-export-xls').addEventListener('click', () => {
        window.Arix.downloadExcel(`attendance-${selectedDate}.xls`, 'Attendance', [['Roll', 'Student', 'Status', 'Remarks'], ...roster.map(r => [r.rollNo, r.fullName, r.status || 'unmarked', r.remarks])]);
      });
      body.querySelectorAll('[data-st]').forEach(btn => btn.addEventListener('click', () => {
        const row = roster.find(r => r.studentId === btn.dataset.sid);
        if (row) { row.status = btn.dataset.st; persistAttDraft(); paint(); }
      }));
      body.querySelectorAll('[data-rem]').forEach(inp => inp.addEventListener('input', () => {
        const row = roster.find(r => r.studentId === inp.dataset.rem);
        if (row) { row.remarks = inp.value; persistAttDraft(); }
      }));
      body.querySelectorAll('[data-open-stu]').forEach(btn => btn.addEventListener('click', () => openStudentProfile(btn.dataset.openStu)));
      body.querySelector('#v2-att-save').addEventListener('click', async e => {
        const unmarked = roster.filter(r => !r.status);
        if (unmarked.length) { toast(`${unmarked.length} student(s) are unmarked. Click "Mark All Present" or set their status first.`, 'error'); return; }
        const reasonEl = body.querySelector('#v2-att-reason');
        const btn = e.currentTarget;
        btn.disabled = true; btn.textContent = 'Saving…';
        try {
          const res = await v2('attendance_2_save', {
            classId: selectedClass, date: selectedDate,
            periodLabel: mode === 'period' ? periodLabel : undefined,
            correctionReason: reasonEl ? reasonEl.value.trim() : undefined,
            rows: roster.map(r => ({ studentId: r.studentId, status: r.status, remarks: r.remarks }))
          });
          window.Arix?.clearDraft?.(draftKey());
          draftRestored = false;
          toast(`Saved attendance for ${res.saved} student(s).`, 'success');
          alreadySaved = true;
          paint();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false; btn.textContent = `Save Attendance (${roster.length} students)`;
        }
      });
    }

    await loadRoster();
  }

  async function openMonthlyAttendanceReport(classId, month) {
    const body = openOverlay('Monthly Attendance Report', 'Auto-calculated percentages and repeated-absence detection.', '<div class="v2-empty">Loading monthly report…</div>');
    async function load(m) {
      let res;
      try {
        res = await v2('attendance_2_monthly_report', { classId, month: m });
      } catch (err) {
        renderModalError(body, err, () => load(m), 'Could not load monthly attendance report.');
        return;
      }
      const rows = res.summary || [];
      body.innerHTML = `
        <div class="v2-toolbar">
          <input type="month" id="v2-mr-month" class="v2-input" value="${esc(res.month)}">
          <button type="button" class="v2-pill-btn" id="v2-mr-csv">Export CSV</button>
          <button type="button" class="v2-pill-btn" id="v2-mr-xls">Export Excel</button>
          <button type="button" class="v2-pill-btn accent" id="v2-mr-back">← Back to Roll Call</button>
        </div>
        <div class="v2-table-wrap"><table class="v2-table"><thead><tr><th>Roll</th><th>Student</th><th>Present</th><th>Late</th><th>Absent</th><th>Excused</th><th>%</th><th>Flag</th></tr></thead><tbody>
          ${rows.map(r => `<tr><td>${esc(r.rollNo || '—')}</td><td>${esc(r.fullName)}</td><td>${r.present}</td><td>${r.late}</td><td>${r.absent}</td><td>${r.excused}</td><td><strong>${r.percent != null ? r.percent + '%' : '—'}</strong></td><td>${r.repeatedAbsence ? '<span class="v2-badge danger">Repeated Absence</span>' : '<span class="v2-badge ok">OK</span>'}</td></tr>`).join('') || '<tr><td colspan="8">No attendance recorded this month.</td></tr>'}
        </tbody></table></div>`;
      body.querySelector('#v2-mr-month').addEventListener('change', e => load(e.target.value));
      body.querySelector('#v2-mr-back').addEventListener('click', () => openAttendance2(classId));
      const exportRows = [['Roll', 'Student', 'Present', 'Late', 'Absent', 'Excused', 'Percent'], ...rows.map(r => [r.rollNo, r.fullName, r.present, r.late, r.absent, r.excused, r.percent ?? ''])];
      body.querySelector('#v2-mr-csv').addEventListener('click', () => window.Arix.downloadCsv(`attendance-report-${res.month}.csv`, exportRows));
      body.querySelector('#v2-mr-xls').addEventListener('click', () => window.Arix.downloadExcel(`attendance-report-${res.month}.xls`, 'MonthlyAttendance', exportRows));
    }
    await load(month);
  }

  // ============================================================
  // 6. ADVANCED GRADEBOOK 2.0 (Section 5.1)
  // ============================================================
  async function openGradebook2(initialClassId) {
    let boot;
    try { boot = await ensureBoot(); }
    catch (err) { toast(err?.message || 'Could not load classes for Gradebook. Please retry.', 'error'); return; }
    const classes = boot.classes || [];
    if (!classes.length) { toast('No classes available.', 'error'); return; }
    let selectedClass = initialClassId || window.Arix.getContext('class_id', classes[0].id);
    if (!classes.some(c => c.id === selectedClass)) selectedClass = classes[0].id;
    let gb = { students: [], assessments: [], scores: {} };
    let dirty = new Map();

    const body = openOverlay('Advanced Gradebook 2.0', 'Spreadsheet marks entry with Tab/Arrow navigation, direct Excel paste, auto-totals, percentages & grades.', '<div class="v2-empty">Loading gradebook…</div>');

    const defaultScale = { 'A+': 90, 'A': 80, 'B+': 70, 'B': 60, 'C': 50, 'D': 35 };
    let scale = (() => {
      try { return { ...defaultScale, ...(JSON.parse(localStorage.getItem('arix_grade_scale') || 'null') || {}) }; }
      catch { return { ...defaultScale }; }
    })();
    function gradeForPct(pct) {
      if (pct == null) return '—';
      for (const [g, min] of Object.entries(scale).sort((a, b) => b[1] - a[1])) {
        if (pct >= Number(min)) return g;
      }
      return 'F';
    }

    async function load() {
      window.Arix.rememberContext('class_id', selectedClass);
      try {
        gb = await v2('gradebook_load', { classId: selectedClass });
        dirty.clear();
        paint();
      } catch (err) {
        renderModalError(body, err, load, 'Could not load gradebook for this class.');
      }
    }

    function paint() {
      const students = gb.students || [];
      const assessments = gb.assessments || [];
      const colTotals = assessments.map(a => {
        const vals = students.map(s => gb.scores[`${s.id}:${a.id}`]).filter(v => v !== undefined && v !== null && v !== '');
        return vals.length ? (vals.reduce((acc, n) => acc + Number(n), 0) / vals.length).toFixed(1) : '—';
      });

      body.innerHTML = `
        <div class="v2-toolbar">
          <select id="v2-gb-class" class="v2-select">${classes.map(c => `<option value="${esc(c.id)}" ${c.id === selectedClass ? 'selected' : ''}>${esc(c.name)}${c.section ? ' · ' + esc(c.section) : ''}</option>`).join('')}</select>
          <span class="v2-badge info">Tip: Tab / Arrows to move · Paste from Excel</span>
          <button type="button" class="v2-pill-btn" id="v2-gb-scale">Grading Scale</button>
          <button type="button" class="v2-pill-btn" id="v2-gb-csv">Export CSV</button>
          <button type="button" class="v2-pill-btn" id="v2-gb-xls">Export Excel</button>
        </div>
        ${assessments.length ? `<div class="v2-table-wrap"><table class="v2-table" id="v2-gb-table"><thead><tr><th>Roll</th><th>Student</th>${assessments.map(a => `<th>${esc(a.title)}<br><small>Max ${esc(a.max_marks)}${a.subjectName ? ' · ' + esc(a.subjectName) : ''}</small></th>`).join('')}<th>Total</th><th>%</th><th>Grade</th></tr></thead><tbody>
          ${students.map((s, rIdx) => {
            let sum = 0, maxSum = 0;
            const cells = assessments.map((a, cIdx) => {
              const key = `${s.id}:${a.id}`;
              const val = gb.scores[key];
              const hasVal = val !== undefined && val !== null && val !== '';
              if (hasVal) { sum += Number(val); maxSum += Number(a.max_marks || 0); }
              return `<td><input type="number" step="0.01" min="0" max="${esc(a.max_marks)}" class="v2-grid-cell ${hasVal ? '' : 'missing'}" data-r="${rIdx}" data-c="${cIdx}" data-sid="${esc(s.id)}" data-aid="${esc(a.id)}" data-max="${esc(a.max_marks)}" value="${hasVal ? esc(val) : ''}" aria-label="${esc(s.fullName)} ${esc(a.title)}"></td>`;
            }).join('');
            const pct = maxSum ? Math.round((sum / maxSum) * 100) : null;
            return `<tr><td>${esc(s.rollNo || '—')}</td><td><strong>${esc(s.fullName)}</strong></td>${cells}<td><strong>${maxSum ? sum.toFixed(1) + '/' + maxSum : '—'}</strong></td><td>${pct != null ? pct + '%' : '—'}</td><td><span class="v2-badge ${pct >= 50 ? 'ok' : pct != null ? 'danger' : ''}">${gradeForPct(pct)}</span></td></tr>`;
          }).join('')}
          <tr style="background:#f8fafc;font-weight:700"><td colspan="2">Class Average</td>${colTotals.map(avg => `<td>${avg}</td>`).join('')}<td colspan="3"></td></tr>
        </tbody></table></div>
        <div class="v2-toolbar" style="margin-top:14px;justify-content:flex-end">
          ${gb.draftCount ? `<span class="v2-badge warn">${gb.draftCount} unpublished draft mark(s) (hidden from families)</span>` : ''}
          <span id="v2-gb-dirty" class="v2-badge ${dirty.size ? 'warn' : 'ok'}">${dirty.size ? dirty.size + ' unsaved change(s)' : 'All saved'}</span>
          <button type="button" class="v2-pill-btn" id="v2-gb-save-draft">Save Draft</button>
          <button type="button" class="v2-pill-btn primary" id="v2-gb-save-final">Save &amp; Publish Marks</button>
        </div>` : '<div class="v2-empty">No assessments created for this class yet. Create an assessment in Teacher/Principal Desk first.</div>'}`;

      body.querySelector('#v2-gb-class').addEventListener('change', e => { selectedClass = e.target.value; load(); });
      const exportRows = () => [
        ['Roll', 'Student', ...assessments.map(a => `${a.title} (/${a.max_marks})`)],
        ...students.map(s => [s.rollNo, s.fullName, ...assessments.map(a => gb.scores[`${s.id}:${a.id}`] ?? '')])
      ];
      body.querySelector('#v2-gb-scale')?.addEventListener('click', () => {
        const cur = Object.entries(scale).map(([g, v]) => `${g}:${v}`).join(', ');
        const next = prompt('Edit grade cutoffs (format: A+:90, A:80, B+:70, B:60, C:50, D:35):', cur);
        if (!next) return;
        const parsed = {};
        next.split(',').forEach(part => {
          const [g, v] = part.split(':').map(x => x.trim());
          const n = Number(v);
          if (g && Number.isFinite(n) && n >= 0 && n <= 100) parsed[g] = n;
        });
        if (Object.keys(parsed).length) {
          scale = parsed;
          try { localStorage.setItem('arix_grade_scale', JSON.stringify(scale)); } catch {}
          paint();
          toast('Grading scale updated.', 'success');
        }
      });
      body.querySelector('#v2-gb-csv').addEventListener('click', () => window.Arix.downloadCsv('gradebook.csv', exportRows()));
      body.querySelector('#v2-gb-xls').addEventListener('click', () => window.Arix.downloadExcel('gradebook.xls', 'Gradebook', exportRows()));

      body.querySelectorAll('.v2-grid-cell').forEach(inp => {
        inp.addEventListener('input', () => {
          const max = Number(inp.dataset.max);
          const v = inp.value.trim();
          const key = `${inp.dataset.sid}:${inp.dataset.aid}`;
          if (v === '') {
            inp.classList.add('missing'); inp.classList.remove('invalid');
            return;
          }
          const num = Number(v);
          if (!Number.isFinite(num) || num < 0 || num > max) {
            inp.classList.add('invalid');
            return;
          }
          inp.classList.remove('invalid', 'missing');
          gb.scores[key] = num;
          dirty.set(key, { studentId: inp.dataset.sid, assessmentId: inp.dataset.aid, marks: num });
          const badge = body.querySelector('#v2-gb-dirty');
          if (badge) { badge.className = 'v2-badge warn'; badge.textContent = `${dirty.size} unsaved change(s)`; }
        });
        inp.addEventListener('keydown', e => {
          const r = Number(inp.dataset.r), c = Number(inp.dataset.c);
          let nr = r, nc = c;
          if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); nr = r + 1; }
          else if (e.key === 'ArrowUp') { e.preventDefault(); nr = r - 1; }
          else if (e.key === 'ArrowRight') { nc = c + 1; }
          else if (e.key === 'ArrowLeft') { nc = c - 1; }
          else return;
          const next = body.querySelector(`.v2-grid-cell[data-r="${nr}"][data-c="${nc}"]`);
          if (next) { next.focus(); next.select(); }
        });
        inp.addEventListener('paste', e => {
          const text = (e.clipboardData || window.clipboardData)?.getData('text');
          if (!text || (!text.includes('\t') && !text.includes('\n'))) return;
          e.preventDefault();
          const startR = Number(inp.dataset.r), startC = Number(inp.dataset.c);
          const lines = text.trim().split(/\r?\n/);
          let applied = 0;
          lines.forEach((line, dr) => {
            line.split('\t').forEach((cellVal, dc) => {
              const target = body.querySelector(`.v2-grid-cell[data-r="${startR + dr}"][data-c="${startC + dc}"]`);
              if (!target) return;
              const num = Number(cellVal.trim());
              const max = Number(target.dataset.max);
              if (Number.isFinite(num) && num >= 0 && num <= max) {
                target.value = String(num);
                target.dispatchEvent(new Event('input', { bubbles: true }));
                applied++;
              }
            });
          });
          toast(`Pasted ${applied} mark(s) from clipboard. Review and Save.`, 'success');
        });
      });

      async function saveGb(finalize) {
        if (!dirty.size && !(finalize && gb.draftCount > 0)) { toast('No changed marks to save.'); return; }
        if (body.querySelector('.v2-grid-cell.invalid')) { toast('Fix highlighted invalid marks before saving.', 'error'); return; }
        try {
          const res = await v2('gradebook_save', { classId: selectedClass, entries: [...dirty.values()], finalize });
          if (res.warning) {
            toast(res.warning, 'error');
          } else {
            toast(`Saved ${res.saved} mark(s)${finalize ? ' and published to students/parents.' : ' as private draft (hidden from students/parents).'}`, 'success');
          }
          await load();
        } catch (err) { toast(err.message, 'error'); }
      }
      body.querySelector('#v2-gb-save-draft')?.addEventListener('click', () => saveGb(false));
      body.querySelector('#v2-gb-save-final')?.addEventListener('click', () => saveGb(true));
    }

    await load();
  }

  // ============================================================
  // 7. CENTRAL APPROVALS PANEL (Section 7.4)
  // ============================================================
  async function openApprovals() {
    const body = openOverlay('Central Approvals Panel', 'Approve or reject leave, expenses, parent requests, report cards & inventory in one place.', '<div class="v2-empty">Loading pending approvals…</div>');
    async function load() {
      try {
        const res = await v2('approvals_queue', {});
        const items = res.items || [];
        body.innerHTML = items.length ? `<div class="v2-list">${items.map(it => `
          <div class="v2-card" data-ap-card="${esc(it.id)}">
            <div class="v2-card-head">
              <div><span class="v2-badge warn">${esc(it.module.replaceAll('_', ' '))}</span> <strong style="margin-left:6px">${esc(it.title)}</strong></div>
              <small style="color:#64748b">${esc(it.requesterName)} · ${new Date(it.createdAt).toLocaleDateString()}</small>
            </div>
            <p style="margin:6px 0 10px;font-size:13.5px;color:#334155">${esc(it.summary)}</p>
            <div class="v2-toolbar" style="margin:0">
              <input type="text" class="v2-input" style="flex:1;min-width:180px" data-ap-note="${esc(it.id)}" placeholder="Optional reviewer comment…">
              <button type="button" class="v2-pill-btn primary" data-ap-dec="approve" data-ap-id="${esc(it.id)}">Approve</button>
              <button type="button" class="v2-pill-btn" style="color:#dc2626;border-color:#fecaca" data-ap-dec="reject" data-ap-id="${esc(it.id)}">Reject</button>
            </div>
          </div>`).join('')}</div>` : '<div class="v2-empty">All caught up! No pending approvals right now.</div>';

        body.querySelectorAll('[data-ap-dec]').forEach(btn => btn.addEventListener('click', async () => {
          const id = btn.dataset.apId;
          const decision = btn.dataset.apDec;
          const comment = body.querySelector(`[data-ap-note="${id}"]`)?.value.trim() || '';
          btn.disabled = true;
          try {
            await v2('approval_decide', { id, decision, comment });
            toast(`Item ${decision}d.`, 'success');
            await load();
          } catch (e) { toast(e.message, 'error'); btn.disabled = false; }
        }));
      } catch (e) {
        body.innerHTML = `<div class="v2-empty">${esc(e.message)}</div>`;
      }
    }
    await load();
  }

  // ============================================================
  // 8. SCHOOL SETUP WIZARD (Section 7.1)
  // ============================================================
  async function openSetupWizard() {
    const body = openOverlay('School Setup Wizard', 'Guided 10-step setup based on your live school records. Continue anytime.', '<div class="v2-empty">Checking live setup progress…</div>', true);
    try {
      const res = await v2('setup_wizard_status', {});
      body.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>Setup Progress: ${res.completed} of ${res.total} steps completed</strong>
          <span class="v2-badge ${res.percent === 100 ? 'ok' : 'info'}">${res.percent}%</span>
        </div>
        <div class="v2-progress"><div class="v2-progress-fill" style="width:${res.percent}%"></div></div>
        <div class="v2-list">${res.steps.map((st, idx) => `
          <div class="v2-row">
            <div><strong>${idx + 1}. ${esc(st.title)} ${st.done ? '✓' : ''}</strong><small>${esc(st.detail)}</small></div>
            ${st.action === 'open_import_centre'
              ? `<button type="button" class="v2-pill-btn ${st.done ? '' : 'primary'}" data-wiz-import="1">${st.done ? 'Manage' : 'Import'}</button>`
              : `<a class="v2-pill-btn ${st.done ? '' : 'primary'}" href="${esc(st.href)}">${st.done ? 'Review' : 'Set up'}</a>`}
          </div>`).join('')}</div>`;
      body.querySelector('[data-wiz-import]')?.addEventListener('click', openImportCentre);
    } catch (e) { body.innerHTML = `<div class="v2-empty">${esc(e.message)}</div>`; }
  }

  // ============================================================
  // 9. ACADEMIC YEAR ROLLOVER ASSISTANT (Section 7.3)
  // ============================================================
  async function openRolloverAssistant() {
    let boot;
    try { boot = await ensureBoot(); }
    catch (err) { toast(err?.message || 'Could not load classes for Rollover. Please retry.', 'error'); return; }
    const classes = boot.classes || [];
    if (!classes.length) { toast('Create classes first.', 'error'); return; }
    let fromClassId = classes[0].id;
    let preview = null;

    const body = openOverlay('Academic Year Rollover Assistant', 'Review eligible, graduating, and manual-review students before promoting. Historical marks & attendance are preserved.', '<div class="v2-empty">Loading class roster…</div>');

    async function load() {
      try {
        preview = await v2('rollover_preview', { fromClassId });
        paint();
      } catch (err) {
        renderModalError(body, err, load, 'Could not load rollover preview.');
      }
    }
    function paint() {
      const students = preview?.students || [];
      body.innerHTML = `
        <div class="v2-toolbar">
          <label>From Class: <select id="v2-ro-from" class="v2-select">${classes.map(c => `<option value="${esc(c.id)}" ${c.id === fromClassId ? 'selected' : ''}>${esc(c.name)}${c.section ? ' · ' + esc(c.section) : ''}</option>`).join('')}</select></label>
          <label>Action: <select id="v2-ro-mode" class="v2-select"><option value="promote">Promote to Class</option><option value="graduate">Graduate to Alumni</option></select></label>
          <label id="v2-ro-to-wrap">Target Class: <select id="v2-ro-to" class="v2-select">${classes.map(c => `<option value="${esc(c.id)}">${esc(c.name)}${c.section ? ' · ' + esc(c.section) : ''}</option>`).join('')}</select></label>
          <input type="text" id="v2-ro-year" class="v2-input" style="max-width:140px" placeholder="Next year e.g. 2027-28">
          <label style="font-size:13px"><input type="checkbox" id="v2-ro-copy-tt"> Copy timetable</label>
        </div>
        <div class="v2-tally">
          <span>Total: ${students.length}</span>
          <span style="color:#16a34a">Eligible: ${preview.eligibleCount}</span>
          <span style="color:#d97706">Needs Review: ${preview.reviewCount}</span>
        </div>
        <div class="v2-table-wrap"><table class="v2-table"><thead><tr><th><input type="checkbox" id="v2-ro-all" checked></th><th>Roll</th><th>Student</th><th>Attendance %</th><th>Avg Marks %</th><th>Status</th></tr></thead><tbody>
          ${students.map(s => `<tr>
            <td><input type="checkbox" class="v2-ro-chk" value="${esc(s.studentId)}" ${s.recommendation === 'eligible' ? 'checked' : ''}></td>
            <td>${esc(s.rollNo || '—')}</td>
            <td><strong>${esc(s.fullName)}</strong></td>
            <td>${s.attendancePercent != null ? s.attendancePercent + '%' : '—'}</td>
            <td>${s.avgPercent != null ? s.avgPercent + '%' : '—'}</td>
            <td><span class="v2-badge ${s.recommendation === 'eligible' ? 'ok' : 'warn'}">${s.recommendation === 'eligible' ? 'Eligible' : 'Manual Review'}</span></td>
          </tr>`).join('') || '<tr><td colspan="6">No active students in this class.</td></tr>'}
        </tbody></table></div>
        <div class="v2-toolbar" style="margin-top:14px;justify-content:flex-end">
          <button type="button" class="v2-pill-btn primary" id="v2-ro-exec">Confirm &amp; Finalise Rollover</button>
        </div>`;

      body.querySelector('#v2-ro-from').addEventListener('change', e => { fromClassId = e.target.value; load(); });
      body.querySelector('#v2-ro-mode').addEventListener('change', e => {
        body.querySelector('#v2-ro-to-wrap').hidden = e.target.value === 'graduate';
      });
      body.querySelector('#v2-ro-all').addEventListener('change', e => {
        body.querySelectorAll('.v2-ro-chk').forEach(cb => { cb.checked = e.target.checked; });
      });
      body.querySelector('#v2-ro-exec').addEventListener('click', async () => {
        const ids = [...body.querySelectorAll('.v2-ro-chk:checked')].map(cb => cb.value);
        if (!ids.length) { toast('Select at least one student.', 'error'); return; }
        const mode = body.querySelector('#v2-ro-mode').value;
        const toClassId = body.querySelector('#v2-ro-to').value;
        const nextAcademicYear = body.querySelector('#v2-ro-year').value.trim();
        const copyTimetable = body.querySelector('#v2-ro-copy-tt').checked;
        if (!confirm(`Confirm ${mode} for ${ids.length} selected student(s)? Historical marks and attendance remain preserved.`)) return;
        try {
          const r = await v2('rollover_execute', { fromClassId, toClassId: mode === 'promote' ? toClassId : undefined, mode, studentIds: ids, nextAcademicYear: nextAcademicYear || undefined, copyTimetable });
          toast(`Rollover complete for ${r.count} student(s).`, 'success');
          await load();
        } catch (err) { toast(err.message, 'error'); }
      });
    }
    await load();
  }

  // ============================================================
  // 10. COMMON IMPORT CENTRE (Section 3.4)
  // ============================================================
  async function openImportCentre() {
    const boot = await ensureBoot();
    const classes = boot.classes || [];
    let parsedRows = [];
    let validation = null;

    const body = openOverlay('Import Data', 'Upload an Excel (.xlsx) or CSV/TSV/TXT file, or paste rows directly. Every row is checked for missing fields and duplicates before atomic saving.', `
      <div class="v2-toolbar">
        <select id="v2-imp-type" class="v2-select">
          <option value="students">Students (full_name, roll_no, mobile, house)</option>
          <option value="parents">Parents (full_name, student_login_id, email)</option>
          <option value="staff">Teachers &amp; Staff (full_name, role, email)</option>
          <option value="attendance">Attendance (student_login_id, attendance_date, status, remarks)</option>
          <option value="marks">Assessment Marks (student_login_id, assessment_title, marks)</option>
          <option value="fee_invoices">Fee Invoices (student_login_id, fee_head, amount, due_date)</option>
          <option value="library_books">Library Books (title, author, isbn, total_copies)</option>
        </select>
        <select id="v2-imp-class" class="v2-select">${classes.map(c => `<option value="${esc(c.id)}">${esc(c.name)}${c.section ? ' · ' + esc(c.section) : ''}</option>`).join('')}</select>
        <input type="file" id="v2-imp-file" accept=".xlsx,.csv,.tsv,.txt,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" class="v2-input">
      </div>
      <textarea id="v2-imp-paste" class="v2-input" style="width:100%;min-height:110px;font-family:monospace" placeholder="Paste CSV or Excel rows here (first row = column headers)…"></textarea>
      <div class="v2-toolbar" style="margin-top:10px">
        <button type="button" class="v2-pill-btn accent" id="v2-imp-validate">1. Preview &amp; Check Rows</button>
        <button type="button" class="v2-pill-btn primary" id="v2-imp-commit" disabled>2. Confirm &amp; Import</button>
      </div>
      <div id="v2-imp-report"></div>`);

    const typeSel = body.querySelector('#v2-imp-type');
    const clsSel = body.querySelector('#v2-imp-class');
    const pasteEl = body.querySelector('#v2-imp-paste');
    const reportEl = body.querySelector('#v2-imp-report');
    const commitBtn = body.querySelector('#v2-imp-commit');

    typeSel.addEventListener('change', () => { clsSel.hidden = typeSel.value !== 'students'; });
    body.querySelector('#v2-imp-file').addEventListener('change', async e => {
      const f = e.target.files?.[0];
      if (!f) return;
      if (/\.xlsx$/i.test(f.name) || f.type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
        try {
          const buf = await f.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let bin = '';
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
          }
          const fileBase64 = btoa(bin);
          const parsed = await v2('import_parse_xlsx', { fileBase64, fileName: f.name });
          parsedRows = parsed.rows || [];
          const hdrs = parsed.headers || Object.keys(parsedRows[0] || {});
          const tsvLines = [hdrs.join('\t'), ...parsedRows.map(r => hdrs.map(h => String(r[h] ?? '').replace(/[\t\r\n]+/g, ' ')).join('\t'))];
          pasteEl.value = tsvLines.join('\n');
          toast(`Loaded ${parsedRows.length} row(s) from Excel sheet "${parsed.sheetName || 'Sheet1'}". Click Preview & Check Rows.`, 'success');
        } catch (err) {
          toast(err.message || 'Could not parse Excel (.xlsx) file.', 'error');
        }
        return;
      }
      pasteEl.value = await f.text();
    });

    function splitCsvLine(line, sep) {
      if (sep === '\t') return line.split('\t').map(v => v.trim());
      const out = [];
      let cur = '', inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
          else inQ = !inQ;
        } else if (ch === sep && !inQ) {
          out.push(cur.trim()); cur = '';
        } else cur += ch;
      }
      out.push(cur.trim());
      return out;
    }

    function parseDelimited(text) {
      const lines = text.trim().split(/\r?\n/).filter(l => l.trim());
      if (lines.length < 2) return [];
      const sep = lines[0].includes('\t') ? '\t' : ',';
      const headers = splitCsvLine(lines[0], sep).map(h => h.toLowerCase().replace(/\s+/g, '_'));
      return lines.slice(1).map(line => {
        const vals = splitCsvLine(line, sep);
        const obj = {};
        headers.forEach((h, i) => { obj[h] = vals[i] || ''; });
        return obj;
      });
    }

    body.querySelector('#v2-imp-validate').addEventListener('click', async () => {
      parsedRows = parseDelimited(pasteEl.value);
      if (!parsedRows.length) { toast('Paste or upload at least a header row and 1 data row.', 'error'); return; }
      try {
        validation = await v2('import_validate', { importType: typeSel.value, classId: clsSel.value, rows: parsedRows });
        commitBtn.disabled = validation.errorCount > 0 || validation.validCount === 0;
        reportEl.innerHTML = `
          <div class="v2-tally">
            <span>Total rows: ${validation.total}</span>
            <span style="color:#16a34a">Valid: ${validation.validCount}</span>
            <span style="color:#dc2626">Errors / Duplicates: ${validation.errorCount}</span>
          </div>
          ${validation.errors.length ? `<div class="v2-list">${validation.errors.map(er => `<div class="v2-row"><div><strong>Row ${er.row} (${esc(er.field)})</strong><small>${esc(er.message)}</small></div><span class="v2-badge danger">Fix</span></div>`).join('')}</div>` : '<div class="v2-empty" style="color:#166534;background:#dcfce7;border-color:#86efac">All rows passed validation! Click "Confirm &amp; Import" to save.</div>'}`;
      } catch (err) { toast(err.message, 'error'); }
    });

    commitBtn.addEventListener('click', async () => {
      if (!parsedRows.length) return;
      commitBtn.disabled = true; commitBtn.textContent = 'Importing…';
      try {
        const res = await v2('import_commit', { importType: typeSel.value, classId: clsSel.value, rows: parsedRows });
        toast(`Imported ${res.imported} record(s) successfully.`, 'success');
        if (res.credentials?.length && window.Arix.credentialExportModal) {
          closeOverlay();
          window.Arix.credentialExportModal('Imported Account Credentials', res.credentials);
        } else {
          reportEl.innerHTML = `<div class="v2-empty" style="color:#166534;background:#dcfce7">Import complete: ${res.imported} record(s) saved.</div>`;
        }
      } catch (err) {
        toast(err.message, 'error');
        commitBtn.disabled = false; commitBtn.textContent = '2. Confirm & Import';
      }
    });
  }

  // ============================================================
  // 11. UNIFIED SCHOOL CALENDAR (Section 9.1)
  // ============================================================
  async function openUnifiedCalendar() {
    let month = todayStr().slice(0, 7);
    const body = openOverlay('Unified School Calendar', 'Exams, holidays, homework deadlines, fee due dates, meetings & events scoped to your role.', '<div class="v2-empty">Loading calendar…</div>');
    async function load() {
      let res;
      try {
        res = await v2('unified_calendar', { month });
      } catch (err) {
        renderModalError(body, err, load, 'Could not load school calendar.');
        return;
      }
      const items = res.items || [];
      body.innerHTML = `
        <div class="v2-toolbar">
          <input type="month" id="v2-cal-month" class="v2-input" value="${esc(res.month)}">
          <span class="v2-badge info">${items.length} item(s) this month</span>
        </div>
        <div class="v2-list">${items.length ? items.map(it => `
          <div class="v2-row">
            <div><strong>${esc(it.title)}</strong><small>${esc(it.date)}${it.endDate && it.endDate !== it.date ? ' → ' + esc(it.endDate) : ''}${it.time ? ' · ' + esc(it.time) : ''}${it.detail ? ' · ' + esc(it.detail) : ''}</small></div>
            <span class="v2-badge ${it.type === 'exam' ? 'danger' : it.type === 'holiday' ? 'ok' : it.type === 'fee' ? 'warn' : 'info'}">${esc(it.type)}</span>
          </div>`).join('') : '<div class="v2-empty">No scheduled events for this month.</div>'}</div>`;
      body.querySelector('#v2-cal-month').addEventListener('change', e => { month = e.target.value; load(); });
    }
    await load();
  }

  // ============================================================
  // 12. CERTIFICATE GENERATOR (Section 8.5 — Auto-Number + Autofill + PDF)
  // ============================================================
  async function openCertificateGenerator(preselectedStudentId = '') {
    let boot = null;
    try {
      boot = await ensureBoot();
    } catch {
      bootCache = null;
      try { boot = await ensureBoot(); } catch (err) {
        const errBody = openOverlay('Certificate Studio', 'Auto-numbered official certificates with automatic student autofill and print-ready PDF.', '<div class="v2-empty">Loading…</div>', true);
        renderModalError(errBody, err, () => openCertificateGenerator(preselectedStudentId), 'Could not load student list for Certificate Studio.');
        return;
      }
    }
    const students = (boot && Array.isArray(boot.students)) ? boot.students : [];
    if (!students.length) {
      openOverlay('Certificate Studio', 'Auto-numbered official certificates with automatic student autofill and print-ready PDF.',
        '<div class="v2-empty">No active students found in this school yet. Add a student first to issue a certificate.</div>', true);
      return;
    }
    const body = openOverlay('Certificate Studio', 'Auto-numbered official certificates with automatic student autofill and print-ready PDF.', `
      <div class="v2-toolbar">
        <select id="v2-cert-student" class="v2-select" style="flex:1">${students.map(s => `<option value="${esc(s.id)}" ${s.id === preselectedStudentId ? 'selected' : ''}>${esc(s.full_name)}${s.roll_no ? ' · Roll ' + esc(s.roll_no) : ''}</option>`).join('')}</select>
        <select id="v2-cert-type" class="v2-select">
          <option value="Bonafide Certificate">Bonafide Certificate</option>
          <option value="Transfer / Leaving Certificate">Transfer / Leaving Certificate</option>
          <option value="Character Certificate">Character Certificate</option>
          <option value="Merit & Achievement Certificate">Merit &amp; Achievement Certificate</option>
        </select>
      </div>
      <div class="v2-toolbar" style="align-items:flex-end">
        <div style="flex:1;min-width:210px">
          <label for="v2-cert-no" style="display:block;font-size:11.5px;font-weight:700;color:#475569;margin-bottom:4px">Certificate Number (auto-generated, editable)</label>
          <input type="text" id="v2-cert-no" class="v2-input" style="width:100%" maxlength="100" autocomplete="off" placeholder="e.g. CERT-2026-0001">
        </div>
        <button type="button" class="v2-pill-btn" id="v2-cert-regen" title="Generate a fresh sequential certificate number">Regenerate No.</button>
        <div>
          <label for="v2-cert-date" style="display:block;font-size:11.5px;font-weight:700;color:#475569;margin-bottom:4px">Issue Date</label>
          <input type="date" id="v2-cert-date" class="v2-input" value="${esc(todayStr())}">
        </div>
      </div>
      <div id="v2-cert-status" style="font-size:12px;color:#64748b;margin:-6px 0 10px;min-height:16px"></div>
      <textarea id="v2-cert-body" class="v2-input" style="width:100%;min-height:90px" placeholder="Certificate statement (auto-filled from student details)…"></textarea>
      <div class="v2-toolbar" style="margin-top:12px;justify-content:flex-end">
        <button type="button" class="v2-pill-btn primary" id="v2-cert-issue">Save &amp; Print Official PDF</button>
      </div>`, true);

    const studentSel = body.querySelector('#v2-cert-student');
    const typeSel = body.querySelector('#v2-cert-type');
    const certNoInput = body.querySelector('#v2-cert-no');
    const dateInput = body.querySelector('#v2-cert-date');
    const bodyInput = body.querySelector('#v2-cert-body');
    const statusLine = body.querySelector('#v2-cert-status');
    const regenBtn = body.querySelector('#v2-cert-regen');
    const issueBtn = body.querySelector('#v2-cert-issue');

    // Guarantee input is always editable and never locked
    certNoInput.readOnly = false;
    certNoInput.disabled = false;
    certNoInput.removeAttribute('readonly');
    certNoInput.removeAttribute('disabled');

    let info = null;
    let userEditedNo = false;
    let autoReqSeq = 0;

    certNoInput.addEventListener('input', () => {
      userEditedNo = true;
      if (statusLine) {
        statusLine.textContent = certNoInput.value.trim()
          ? 'Using custom certificate number.'
          : 'Enter a certificate number or click Regenerate No.';
      }
    });

    function fillStatement() {
      const ctype = typeSel.value;
      const issueDate = dateInput.value || todayStr();
      const selStudent = students.find(s => s.id === studentSel.value);
      const fullName = info?.fullName || selStudent?.full_name || 'Student';
      const loginId = info?.loginId || selStudent?.login_id || '';
      const rollNo = info?.rollNo || selStudent?.roll_no || '';
      const className = info?.className || '';
      const schoolName = info?.schoolName || sessionSchool?.name || 'ArixSchool';
      bodyInput.value = `This is to certify that ${fullName}${loginId ? ' (Student ID: ' + loginId + (rollNo ? ', Roll No: ' + rollNo : '') + ')' : (rollNo ? ' (Roll No: ' + rollNo + ')' : '')} is a bonafide student${className ? ' of ' + className : ''} at ${schoolName}. This ${ctype} is issued on ${issueDate} from official school records.`;
    }

    function localFallbackCertNo() {
      const yr = new Date().getFullYear();
      const suffix = String(Date.now()).slice(-4);
      return `CERT-${yr}-${suffix}`;
    }

    // Immediately populate statement from boot data so the form is instantly usable
    fillStatement();

    async function refreshAuto(forceNewNumber = false) {
      const sid = studentSel.value;
      if (!sid) return;
      const reqId = ++autoReqSeq;
      if (forceNewNumber) userEditedNo = false;
      const existingNo = forceNewNumber ? '' : certNoInput.value.trim();
      if (statusLine) statusLine.textContent = existingNo ? 'Loading student details…' : 'Generating sequential certificate number…';
      try {
        const payload = { studentId: sid };
        if (existingNo) payload.keepNumber = existingNo;
        const r = await v2('certificate_next_number', payload);
        if (reqId !== autoReqSeq) return;
        info = r.studentInfo || info;
        // Respect anything the user typed while the request was in flight
        if (r.certificateNumber && !userEditedNo) {
          certNoInput.value = r.certificateNumber;
        } else if (r.certificateNumber && !certNoInput.value.trim()) {
          certNoInput.value = r.certificateNumber;
        }
        if (r.issueDate && !dateInput.value) dateInput.value = r.issueDate;
        fillStatement();
        if (statusLine) statusLine.textContent = userEditedNo
          ? 'Using custom certificate number.'
          : 'Sequential number ready — you can edit it anytime.';
      } catch {
        if (reqId !== autoReqSeq) return;
        if (!userEditedNo && !certNoInput.value.trim()) {
          certNoInput.value = localFallbackCertNo();
        }
        fillStatement();
        if (statusLine) statusLine.textContent = 'Editable certificate number ready (you can customize it before saving).';
      }
    }

    studentSel.addEventListener('change', () => refreshAuto(false));
    typeSel.addEventListener('change', fillStatement);
    dateInput.addEventListener('change', fillStatement);
    regenBtn.addEventListener('click', () => refreshAuto(true));
    await refreshAuto(true);

    issueBtn.addEventListener('click', async () => {
      const sid = studentSel.value;
      const certType = typeSel.value;
      let certNo = certNoInput.value.trim();
      const issueDate = dateInput.value || todayStr();
      const statement = bodyInput.value.trim();
      if (!sid) { toast('Please select a student.', 'error'); studentSel.focus(); return; }
      if (!certNo) {
        certNo = localFallbackCertNo();
        certNoInput.value = certNo;
      }
      if (!issueDate) { toast('Please choose an issue date.', 'error'); dateInput.focus(); return; }
      issueBtn.disabled = true;
      try {
        const selStudent = students.find(s => s.id === sid);
        const studentName = info?.fullName || selStudent?.full_name || 'Student';
        await modApi('create', {
          module: 'certificates',
          title: `${certType} — ${studentName}`,
          status: 'issued',
          data: { student_id: sid, certificate_type: certType, certificate_number: certNo, issue_date: issueDate, status: 'issued' }
        });
        toast('Certificate saved and issued.', 'success');
        printOfficialCertificate({
          schoolName: info?.schoolName || sessionSchool?.name || 'ArixSchool',
          studentName,
          className: info?.className || '',
          rollNo: info?.rollNo || selStudent?.roll_no || '',
          loginId: info?.loginId || selStudent?.login_id || '',
          certificateType: certType,
          certificateNumber: certNo,
          issueDate,
          statement,
          verificationCode: info?.verificationCode || ''
        });
        userEditedNo = false;
        await refreshAuto(true);
      } catch (e) {
        if (e && e.status === 409) {
          toast(e.message || 'That certificate number already exists — generating a fresh number.', 'error');
          userEditedNo = false;
          await refreshAuto(true);
        } else {
          toast(e?.message || 'Could not issue certificate. Please retry.', 'error');
        }
      } finally {
        issueBtn.disabled = false;
      }
    });
  }

  function printOfficialCertificate(c) {
    const html = `
      <main style="max-width:740px;margin:28px auto;padding:42px;border:4px double #182338;border-radius:10px;font-family:Georgia,serif;color:#182338;text-align:center">
        <div style="font-size:13px;letter-spacing:3px;text-transform:uppercase;color:#475569;font-family:Arial,sans-serif;font-weight:700">${esc(c.schoolName)}</div>
        <h1 style="margin:12px 0 6px;font-size:28px">${esc(c.certificateType)}</h1>
        <div style="font-family:Arial,sans-serif;font-size:12px;color:#64748b">Certificate No: <strong>${esc(c.certificateNumber)}</strong> · Issued: ${esc(c.issueDate)}</div>
        <p style="margin:28px auto;font-size:17px;line-height:1.8;max-width:600px">${esc(c.statement || `This is to certify that ${c.studentName} (${c.loginId}, ${c.className}) is recorded in good standing at ${c.schoolName}.`)}</p>
        <div style="display:flex;justify-content:space-between;margin-top:52px;font-family:Arial,sans-serif;font-size:13px">
          <div><div style="border-top:1px solid #334155;padding-top:6px;min-width:160px">Date: ${esc(c.issueDate)}</div></div>
          <div><div style="border-top:1px solid #334155;padding-top:6px;min-width:180px">Principal / Authorised Signatory</div></div>
        </div>
        ${c.verificationCode ? `<div style="margin-top:24px;font-family:monospace;font-size:11px;color:#64748b">Verification Code: ${esc(c.verificationCode)}</div>` : ''}
      </main>`;
    window.Arix.printHtml(`${c.certificateType} - ${c.studentName}`, html);
  }

  // ============================================================
  // 13. PARENT REQUESTS, STUDENT HOMEWORK SUBMISSION, FOLLOW-UP, PREFS, BACKUP
  // ============================================================
  function openParentRequestModal(children) {
    if (!children.length) { toast('No linked children found.', 'error'); return; }
    const body = openOverlay('Submit Parent Request', 'Requests are sent to the school for review and approval before official records change.', `
      <form id="v2-pr-form" class="v2-list">
        <label>Child <select name="student_id" class="v2-select" style="width:100%" required>${children.map(c => `<option value="${esc(c.studentId)}">${esc(c.fullName)} (${esc(c.className)})</option>`).join('')}</select></label>
        <label>Request Type <select name="request_type" class="v2-select" style="width:100%" required>
          <option value="absence_notice">Student Absence Notification</option>
          <option value="leave_request">Student Leave Request</option>
          <option value="contact_correction">Address / Contact Correction</option>
          <option value="certificate_request">Certificate Request</option>
          <option value="ptm_request">Parent-Teacher Meeting Request</option>
        </select></label>
        <label>Date <input type="date" name="request_date" class="v2-input" style="width:100%" value="${esc(todayStr())}"></label>
        <label>Details <textarea name="details" class="v2-input" style="width:100%;min-height:80px" required placeholder="Provide clear details for the school office…"></textarea></label>
        <button type="submit" class="v2-pill-btn primary" style="justify-content:center">Submit Request</button>
      </form>`, true);
    body.querySelector('#v2-pr-form').addEventListener('submit', async e => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const rtype = String(fd.get('request_type'));
      try {
        await modApi('create', {
          module: 'parent_requests',
          title: `${rtype.replaceAll('_', ' ')} (${fd.get('request_date') || todayStr()})`,
          status: 'pending',
          data: { student_id: fd.get('student_id'), request_type: rtype, request_date: fd.get('request_date') || todayStr(), details: fd.get('details'), approval_status: 'pending' }
        });
        toast('Request submitted to school for approval.', 'success');
        closeOverlay();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function openHomeworkSubmitModal(homeworkId, homeworkTitle, classId) {
    const body = openOverlay(`Submit Homework: ${homeworkTitle}`, 'Submit your answer text or a link to your completed worksheet.', `
      <form id="v2-hw-form" class="v2-list">
        <label>Your Answer / Notes <textarea name="submission_text" class="v2-input" style="width:100%;min-height:90px" placeholder="Write your answer or notes…"></textarea></label>
        <label>Attachment / Document URL (optional) <input type="url" name="submission_url" class="v2-input" style="width:100%" placeholder="https://…"></label>
        <button type="submit" class="v2-pill-btn primary" style="justify-content:center">Submit Homework</button>
      </form>`, true);
    body.querySelector('#v2-hw-form').addEventListener('submit', async e => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const text = String(fd.get('submission_text') || '').trim();
      const url = String(fd.get('submission_url') || '').trim();
      if (!text && !url) { toast('Enter your answer text or attach a link.', 'error'); return; }
      try {
        await modApi('create', {
          module: 'homework_submissions',
          title: `Submission: ${homeworkTitle}`,
          status: 'submitted',
          data: { homework_id: homeworkId, class_id: classId, student_id: sessionUser.id, submission_text: text || undefined, submission_url: url || undefined, submitted_at: new Date().toISOString(), review_status: 'submitted' }
        });
        toast('Homework submitted! Your teacher can now review it.', 'success');
        closeOverlay();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  function openFollowupModal(studentId, studentName, classId) {
    const body = openOverlay(`Student Follow-Up: ${studentName}`, 'Record a follow-up note based on real attendance or academic progress.', `
      <form id="v2-fu-form" class="v2-list">
        <label>Reason <select name="reason" class="v2-select" style="width:100%" required>
          <option value="repeated_absence">Repeated absence</option>
          <option value="declining_marks">Declining marks</option>
          <option value="missing_assignments">Missing assignments</option>
          <option value="incomplete_assessments">Incomplete assessments</option>
          <option value="other">Other</option>
        </select></label>
        <label>Follow-up Note <textarea name="note" class="v2-input" style="width:100%;min-height:80px" required></textarea></label>
        <button type="submit" class="v2-pill-btn primary" style="justify-content:center">Save Follow-Up</button>
      </form>`, true);
    body.querySelector('#v2-fu-form').addEventListener('submit', async e => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      try {
        await modApi('create', {
          module: 'student_followups',
          title: `Follow-up: ${studentName}`,
          status: 'open',
          data: { student_id: studentId, class_id: classId || undefined, reason: fd.get('reason'), note: fd.get('note'), followup_status: 'open' }
        });
        toast('Follow-up note saved.', 'success');
        openStudentProfile(studentId);
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function openNotificationPrefs() {
    try { await ensureBoot(); }
    catch (err) { toast(err?.message || 'Could not load notification settings. Please retry.', 'error'); return; }
    const res = await modApi('list', { module: 'notification_preferences', limit: 1 }).catch(() => ({ records: [] }));
    const existing = (res.records || [])[0] || null;
    const d = existing?.data || { important_alerts: true, routine_updates: true, digest_frequency: 'instant', reminder_frequency: 'all' };
    const body = openOverlay('Notification Preferences', 'Control which updates you receive and how often reminders are delivered.', `
      <form id="v2-np-form" class="v2-list">
        <label class="v2-row"><span><strong>Important Notifications</strong><small>Attendance alerts, approvals, exams &amp; fee due dates</small></span><input type="checkbox" name="important_alerts" ${d.important_alerts !== false ? 'checked' : ''}></label>
        <label class="v2-row"><span><strong>Routine Updates</strong><small>General notices, library updates &amp; timetable notes</small></span><input type="checkbox" name="routine_updates" ${d.routine_updates !== false ? 'checked' : ''}></label>
        <label>Summary Digest <select name="digest_frequency" class="v2-select" style="width:100%">
          ${['instant', 'daily', 'weekly', 'off'].map(v => `<option value="${v}" ${d.digest_frequency === v ? 'selected' : ''}>${v}</option>`).join('')}
        </select></label>
        <label>Reminder Frequency <select name="reminder_frequency" class="v2-select" style="width:100%">
          ${['all', 'important_only', 'daily_digest', 'off'].map(v => `<option value="${v}" ${d.reminder_frequency === v ? 'selected' : ''}>${v.replaceAll('_', ' ')}</option>`).join('')}
        </select></label>
        <button type="submit" class="v2-pill-btn primary" style="justify-content:center">Save Preferences</button>
      </form>`, true);
    body.querySelector('#v2-np-form').addEventListener('submit', async e => {
      e.preventDefault();
      const form = e.currentTarget;
      const payload = {
        user_id: sessionUser.id,
        important_alerts: Boolean(form.querySelector('[name="important_alerts"]').checked),
        routine_updates: Boolean(form.querySelector('[name="routine_updates"]').checked),
        digest_frequency: form.querySelector('[name="digest_frequency"]').value,
        reminder_frequency: form.querySelector('[name="reminder_frequency"]').value
      };
      try {
        if (existing) await modApi('update', { id: existing.id, version: existing.version, title: 'My Notification Preferences', data: payload });
        else await modApi('create', { module: 'notification_preferences', title: 'My Notification Preferences', data: payload });
        toast('Notification preferences saved.', 'success');
        closeOverlay();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function openActivityAndBackup() {
    const body = openOverlay('Activity History & School Backup', 'Live audit log of administrative actions and secure JSON school backup (passwords & tokens are never exported).', '<div class="v2-empty">Loading activity log…</div>');
    try {
      const res = await v2('activity_history', { limit: 40 });
      body.innerHTML = `
        <div class="v2-toolbar">
          <button type="button" class="v2-pill-btn primary" id="v2-export-backup">Download Complete School Backup (JSON)</button>
          <label class="v2-pill-btn accent" style="cursor:pointer">Verify Backup File<input type="file" id="v2-verify-backup" accept=".json,application/json" hidden></label>
          <label class="v2-pill-btn" style="cursor:pointer;border-color:#f59e0b;color:#92400e">Restore Backup<input type="file" id="v2-restore-backup" accept=".json,application/json" hidden></label>
        </div>
        <div id="v2-backup-verify-out"></div>
        <div class="v2-table-wrap"><table class="v2-table"><thead><tr><th>When</th><th>User</th><th>Action</th><th>Entity</th></tr></thead><tbody>
          ${(res.events || []).map(ev => `<tr><td>${new Date(ev.createdAt).toLocaleString()}</td><td>${esc(ev.actorName)} <small>(${esc(ev.actorRole)})</small></td><td><strong>${esc(String(ev.action || '').replaceAll('_', ' '))}</strong></td><td>${esc(ev.entityType || '—')}</td></tr>`).join('') || '<tr><td colspan="4">No audit events recorded yet.</td></tr>'}
        </tbody></table></div>`;
      body.querySelector('#v2-export-backup').addEventListener('click', async e => {
        const btn = e.currentTarget; btn.disabled = true; btn.textContent = 'Preparing backup…';
        try {
          const bk = await v2('export_school_backup', {});
          const blob = new Blob([JSON.stringify(bk, null, 2)], { type: 'application/json;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = `arixschool-backup-${todayStr()}.json`;
          document.body.appendChild(a); a.click();
          setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
          toast('Secure school backup downloaded.', 'success');
        } catch (err) { toast(err.message, 'error'); }
        finally { btn.disabled = false; btn.textContent = 'Download Secure School Backup (JSON)'; }
      });
      body.querySelector('#v2-verify-backup')?.addEventListener('change', async e => {
        const f = e.target.files?.[0];
        if (!f) return;
        const out = body.querySelector('#v2-backup-verify-out');
        try {
          const parsed = JSON.parse(await f.text());
          const vr = await v2('verify_school_backup', { backup: parsed });
          const summary = Object.entries(vr.counts || {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
          out.innerHTML = vr.valid
            ? `<div class="v2-hint" style="background:#dcfce7;border-color:#86efac;color:#166534"><strong>Backup Verified ✓</strong> (${esc(vr.schoolName)} · Exported ${esc(vr.exportedAt || '')})<br>${esc(summary)}</div>`
            : `<div class="v2-hint" style="background:#fee2e2;border-color:#fca5a5;color:#991b1b"><strong>Backup Issues Found:</strong> ${esc((vr.issues || []).join(' | '))}</div>`;
        } catch (err) {
          out.innerHTML = `<div class="v2-hint" style="background:#fee2e2;border-color:#fca5a5;color:#991b1b">${esc(err.message || 'Invalid JSON backup file.')}</div>`;
        }
      });
      body.querySelector('#v2-restore-backup')?.addEventListener('change', async e => {
        const f = e.target.files?.[0];
        if (!f) return;
        const out = body.querySelector('#v2-backup-verify-out');
        try {
          const parsed = JSON.parse(await f.text());
          const dry = await v2('restore_school_backup', { backup: parsed, dryRun: true });
          const summary = Object.entries(dry.counts || {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
          if (!confirm(`Restore complete backup for ${dry.schoolName || 'this school'} (exported ${dry.exportedAt || ''})?\n\nDatasets: ${summary}\n\nExisting records with matching IDs will be updated.`)) {
            e.target.value = '';
            return;
          }
          out.innerHTML = '<div class="v2-hint">Restoring school backup… please wait.</div>';
          const rr = await v2('restore_school_backup', { backup: parsed, confirmRestore: true });
          const rSum = Object.entries(rr.restoredCounts || rr.counts || {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
          out.innerHTML = `<div class="v2-hint" style="background:#dcfce7;border-color:#86efac;color:#166534"><strong>Backup Restored ✓</strong><br>${esc(rSum)}</div>`;
          toast('School backup restored successfully.', 'success');
        } catch (err) {
          out.innerHTML = `<div class="v2-hint" style="background:#fee2e2;border-color:#fca5a5;color:#991b1b">${esc(err.message || 'Backup restore failed.')}</div>`;
        } finally {
          e.target.value = '';
        }
      });
    } catch (e) { body.innerHTML = `<div class="v2-empty">${esc(e.message)}</div>`; }
  }

  // ============================================================
  // 13B. CONTEXTUAL STUDENT EDIT & BULK OPERATIONS STUDIO (Sections 2.4 & 3.3)
  // ============================================================
  async function openQuickStudentEdit(student) {
    let boot;
    try { boot = await ensureBoot(); }
    catch (err) { toast(err?.message || 'Could not load classes. Please retry.', 'error'); return; }
    const classes = boot.classes || [];
    const body = openOverlay(`Update Student: ${student.fullName}`, 'Change class, roll number, or account status directly without leaving the profile.', `
      <form id="v2-qse-form" class="v2-list">
        <label>Class <select name="classId" class="v2-select" style="width:100%" required>${classes.map(c => `<option value="${esc(c.id)}" ${c.id === student.classId ? 'selected' : ''}>${esc(c.name)}${c.section ? ' · ' + esc(c.section) : ''}</option>`).join('')}</select></label>
        <label>Roll Number <input type="text" name="rollNo" class="v2-input" style="width:100%" value="${esc(student.rollNo || '')}" maxlength="40"></label>
        <label class="v2-row"><span><strong>Account Active</strong><small>Uncheck to deactivate sign-in and revoke active sessions</small></span><input type="checkbox" name="active" ${student.active !== false ? 'checked' : ''}></label>
        <div class="v2-toolbar" style="justify-content:flex-end;margin:8px 0 0">
          <button type="button" class="v2-pill-btn" id="v2-qse-back">Back to Profile</button>
          <button type="submit" class="v2-pill-btn primary">Save Changes</button>
        </div>
      </form>`, true);
    body.querySelector('#v2-qse-back').addEventListener('click', () => openStudentProfile(student.id));
    body.querySelector('#v2-qse-form').addEventListener('submit', async e => {
      e.preventDefault();
      const form = e.currentTarget;
      const fd = new FormData(form);
      try {
        await v2('student_quick_update', {
          studentId: student.id,
          classId: fd.get('classId'),
          rollNo: String(fd.get('rollNo') || '').trim(),
          active: Boolean(form.querySelector('[name="active"]').checked)
        });
        toast('Student details updated.', 'success');
        openStudentProfile(student.id);
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function openBulkOperations() {
    let boot;
    try { boot = await ensureBoot(); }
    catch (err) { toast(err?.message || 'Could not load bulk actions. Please retry.', 'error'); return; }
    const classes = boot.classes || [];
    const students = boot.students || [];
    const staff = boot.staff || [];
    const role = sessionUser?.role || '';
    if (!['principal', 'teacher'].includes(role)) { toast('Bulk operations require Principal or Teacher access.', 'error'); return; }

    let op = role === 'principal' ? 'assign_class' : 'publish_report_cards';
    const body = openOverlay('Bulk Actions', 'Update multiple students or records at once. Every action shows the exact count and asks for confirmation.', '<div class="v2-empty">Loading…</div>');

    async function paint() {
      let rows = [];
      let extraControl = '';
      if (op === 'assign_class' || op === 'set_active_off' || op === 'set_active_on') {
        rows = students.map(st => ({ id: st.id, title: st.full_name || st.fullName || 'Student', sub: `Roll ${st.roll_no || st.profile?.roll_no || '—'}` }));
        if (op === 'assign_class') {
          extraControl = `<select id="v2-bk-class" class="v2-select">${classes.map(c => `<option value="${esc(c.id)}">Move to: ${esc(c.name)}${c.section ? ' · ' + esc(c.section) : ''}</option>`).join('')}</select>`;
        }
      } else if (op === 'publish_report_cards') {
        const rc = await modApi('list', { module: 'report_cards', limit: 60 }).catch(() => ({ records: [] }));
        rows = (rc.records || []).filter(r => r.status !== 'published' && r.status !== 'archived').map(r => ({ id: r.id, title: r.title, sub: `Status: ${r.status}` }));
      } else if (op === 'archive_records') {
        const rec = await modApi('list', { module: 'announcements', limit: 60 }).catch(() => ({ records: [] }));
        rows = (rec.records || []).filter(r => r.status !== 'archived').map(r => ({ id: r.id, title: r.title, sub: `Notice · ${r.status}` }));
      } else if (op === 'assign_teacher_subjects') {
        const teachers = staff.filter(x => x.role === 'teacher');
        extraControl = `<select id="v2-bk-teacher" class="v2-select">${teachers.map(t => `<option value="${esc(t.id)}">Assign to: ${esc(t.full_name)}</option>`).join('')}</select>`;
        rows = (boot.subjects || []).map(sb => ({ id: sb.id, title: sb.name, sub: classes.find(c => c.id === sb.class_id)?.name || 'Class' }));
      }

      body.innerHTML = `
        <div class="v2-toolbar">
          <select id="v2-bk-op" class="v2-select">
            ${role === 'principal' ? '<option value="assign_class">Move Students to Another Class</option>' : ''}
            ${role === 'principal' ? '<option value="set_active_off">Deactivate Selected Student Accounts</option>' : ''}
            ${role === 'principal' ? '<option value="set_active_on">Activate Selected Student Accounts</option>' : ''}
            ${role === 'principal' ? '<option value="assign_teacher_subjects">Assign Multiple Subjects to a Teacher</option>' : ''}
            <option value="publish_report_cards">Publish Selected Report Cards</option>
            ${role === 'principal' ? '<option value="archive_records">Archive Selected Notices</option>' : ''}
          </select>
          ${extraControl}
          <span class="v2-badge info" id="v2-bk-count">0 selected</span>
        </div>
        <div class="v2-table-wrap"><table class="v2-table"><thead><tr><th style="width:40px"><input type="checkbox" id="v2-bk-all"></th><th>Record</th><th>Details</th></tr></thead><tbody>
          ${rows.map(r => `<tr><td><input type="checkbox" class="v2-bk-chk" value="${esc(r.id)}"></td><td><strong>${esc(r.title)}</strong></td><td>${esc(r.sub)}</td></tr>`).join('') || '<tr><td colspan="3">No eligible records found for this action.</td></tr>'}
        </tbody></table></div>
        <div class="v2-toolbar" style="margin-top:14px;justify-content:flex-end">
          <button type="button" class="v2-pill-btn primary" id="v2-bk-run" disabled>Apply Bulk Action</button>
        </div>`;

      const opSel = body.querySelector('#v2-bk-op');
      opSel.value = op;
      opSel.addEventListener('change', () => { op = opSel.value; paint(); });

      const syncCount = () => {
        const n = body.querySelectorAll('.v2-bk-chk:checked').length;
        const badge = body.querySelector('#v2-bk-count');
        const runBtn = body.querySelector('#v2-bk-run');
        if (badge) badge.textContent = `${n} selected`;
        if (runBtn) { runBtn.disabled = n === 0; runBtn.textContent = n ? `Apply to ${n} Record(s)` : 'Apply Bulk Action'; }
      };
      body.querySelector('#v2-bk-all')?.addEventListener('change', e => {
        body.querySelectorAll('.v2-bk-chk').forEach(cb => { cb.checked = e.target.checked; });
        syncCount();
      });
      body.querySelectorAll('.v2-bk-chk').forEach(cb => cb.addEventListener('change', syncCount));

      body.querySelector('#v2-bk-run')?.addEventListener('click', async () => {
        const ids = [...body.querySelectorAll('.v2-bk-chk:checked')].map(cb => cb.value);
        if (!ids.length) return;
        if (!confirm(`Confirm applying this bulk action to ${ids.length} selected record(s)?`)) return;
        const payload = { ids };
        if (op === 'assign_class') { payload.operation = 'assign_class'; payload.targetClassId = body.querySelector('#v2-bk-class')?.value; }
        else if (op === 'set_active_off') { payload.operation = 'set_active'; payload.active = false; }
        else if (op === 'set_active_on') { payload.operation = 'set_active'; payload.active = true; }
        else if (op === 'assign_teacher_subjects') { payload.operation = 'assign_teacher_subjects'; payload.teacherId = body.querySelector('#v2-bk-teacher')?.value; }
        else payload.operation = op;
        try {
          const res = await v2('bulk_operation', payload);
          toast(`Bulk action complete: ${res.affected} record(s) updated.`, 'success');
          bootCache = null;
          await paint();
        } catch (err) { toast(err.message, 'error'); }
      });
    }
    await paint();
  }

  // ============================================================
  // 14. MOUNT UNIVERSAL SPEED-FIRST BAR ON EVERY AUTHENTICATED PAGE
  // ============================================================
  async function mountSpeedBar() {
    if (document.getElementById('arix-v2-speed-bar')) return;
    if (!window.Arix) return;
    try {
      const me = await window.Arix.auth('me', {});
      sessionUser = me.user;
      sessionSchool = me.school;
    } catch {
      return; // Not signed in on this page
    }
    const role = sessionUser.role;
    const bar = document.createElement('div');
    bar.id = 'arix-v2-speed-bar';
    bar.className = 'v2-speed-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'ArixSchool 2.0 Speed-First Controls');

    const leftButtons = [
      `<button type="button" class="v2-pill-btn primary" id="v2-bar-today">Today</button>`,
      `<button type="button" class="v2-pill-btn" id="v2-bar-cmd">Search <span class="v2-kbd">Ctrl+K</span></button>`,
      `<button type="button" class="v2-pill-btn accent" id="v2-bar-create">＋ New</button>`
    ];
    if (role === 'principal' || role === 'teacher') {
      leftButtons.push(`<button type="button" class="v2-pill-btn" id="v2-bar-att">Attendance</button>`);
      leftButtons.push(`<button type="button" class="v2-pill-btn" id="v2-bar-gb">Marks</button>`);
    }
    if (['principal', 'hr_manager', 'accountant', 'admissions_officer'].includes(role)) {
      leftButtons.push(`<button type="button" class="v2-pill-btn" id="v2-bar-approvals">Approvals</button>`);
    }

    const moreItems = [
      { id: 'cal', title: 'School Calendar', sub: 'Exams, holidays, fees & deadlines', run: openUnifiedCalendar }
    ];
    if (role === 'principal' || role === 'teacher') {
      moreItems.push({ id: 'bulk', title: 'Bulk Actions', sub: 'Update multiple students or records at once', run: openBulkOperations });
    }
    if (['principal', 'teacher', 'accountant', 'librarian'].includes(role)) {
      moreItems.push({ id: 'import', title: 'Import Data', sub: 'Upload CSV or paste from Excel', run: openImportCentre });
    }
    if (role === 'principal') {
      moreItems.push(
        { id: 'setup', title: 'School Setup Wizard', sub: 'Guided 10-step setup checklist', run: openSetupWizard },
        { id: 'rollover', title: 'Academic Year Rollover', sub: 'Promote classes & archive previous year', run: openRolloverAssistant },
        { id: 'certs', title: 'Certificate Studio', sub: 'Auto-numbered print-ready PDF certificates', run: () => openCertificateGenerator() },
        { id: 'backup', title: 'Activity & Backup', sub: 'Audit log, download & verify school backup', run: openActivityAndBackup }
      );
    }
    moreItems.push({ id: 'prefs', title: 'Alert Settings', sub: 'Control notifications & daily summaries', run: openNotificationPrefs });

    const connState = window.Arix?.getConnectivityState?.() || (navigator.onLine === false ? 'offline' : 'online');
    const connLabel = connState === 'offline' ? 'Offline' : connState === 'slow' ? 'Slow network' : connState === 'reconnecting' ? 'Reconnecting…' : 'Online';

    bar.innerHTML = `
      <div class="v2-speed-left">${leftButtons.join('')}</div>
      <div class="v2-speed-right">
        <span class="v2-conn-pill ${esc(connState)}" id="v2-conn-pill" title="Live connection status"><span class="v2-conn-dot"></span><span id="v2-conn-text">${esc(connLabel)}</span></span>
        <div class="v2-more-wrap">
          <button type="button" class="v2-pill-btn" id="v2-bar-more" aria-expanded="false" aria-haspopup="menu">More ▾</button>
          <div class="v2-more-menu" id="v2-more-menu" role="menu" hidden>
            ${moreItems.map((it, idx) => `<button type="button" class="v2-more-item" role="menuitem" data-more-idx="${idx}"><strong>${esc(it.title)}</strong><small>${esc(it.sub)}</small></button>`).join('')}
          </div>
        </div>
      </div>`;
    document.body.classList.add('has-v2-bar');
    document.body.prepend(bar);

    window.addEventListener('arix:connectivity', e => {
      const st = e?.detail?.state || 'online';
      const pill = document.getElementById('v2-conn-pill');
      const txt = document.getElementById('v2-conn-text');
      if (pill) pill.className = 'v2-conn-pill ' + st;
      if (txt) txt.textContent = st === 'offline' ? 'Offline' : st === 'slow' ? 'Slow network' : st === 'reconnecting' ? 'Reconnecting…' : 'Online';
    });

    const moreBtn = bar.querySelector('#v2-bar-more');
    const moreMenu = bar.querySelector('#v2-more-menu');
    moreBtn?.addEventListener('click', e => {
      e.stopPropagation();
      const open = moreMenu.hidden;
      moreMenu.hidden = !open;
      moreBtn.setAttribute('aria-expanded', String(open));
    });
    document.addEventListener('click', e => {
      if (moreMenu && !moreMenu.hidden && !bar.contains(e.target)) {
        moreMenu.hidden = true;
        moreBtn?.setAttribute('aria-expanded', 'false');
      }
    });
    moreMenu?.querySelectorAll('[data-more-idx]').forEach(btn => btn.addEventListener('click', () => {
      moreMenu.hidden = true;
      moreBtn?.setAttribute('aria-expanded', 'false');
      const it = moreItems[Number(btn.dataset.moreIdx)];
      if (it && it.run) it.run();
    }));

    bar.querySelector('#v2-bar-today')?.addEventListener('click', openTodayDashboard);
    bar.querySelector('#v2-bar-cmd')?.addEventListener('click', openCommandCentre);
    bar.querySelector('#v2-bar-create')?.addEventListener('click', openQuickCreate);
    bar.querySelector('#v2-bar-att')?.addEventListener('click', () => openAttendance2());
    bar.querySelector('#v2-bar-gb')?.addEventListener('click', () => openGradebook2());
    bar.querySelector('#v2-bar-approvals')?.addEventListener('click', openApprovals);
  }

  document.addEventListener('DOMContentLoaded', () => {
    setTimeout(mountSpeedBar, 120);
  });

  window.ArixV2 = {
    openTodayDashboard,
    openCommandCentre,
    openQuickCreate,
    openStudentProfile,
    openAttendance2,
    openGradebook2,
    openApprovals,
    openSetupWizard,
    openRolloverAssistant,
    openImportCentre,
    openUnifiedCalendar,
    openCertificateGenerator,
    openNotificationPrefs,
    openActivityAndBackup,
    openBulkOperations,
    openQuickStudentEdit,
    printFeeReceipt,
    printOfficialCertificate
  };
})();
