'use strict';
(() => {
  const app = document.getElementById('app');
  let me = null, school = null, activeView = 'overview', dash = null;
  const nav = [
    { id: 'overview', label: 'Home', icon: '⌂' },
    { id: 'updates', label: 'Updates', icon: '🔔' },
    { id: 'attendance', label: 'Attendance', icon: '✓' },
    { id: 'results', label: 'Marks', icon: '▤' },
    { id: 'remarks', label: 'Notes', icon: '✎' },
    { id: 'analytics', label: 'Analytics', icon: '⌁' }
  ];

  function goRole(role) {
    if (role === 'principal') location.href = '/principal.html';
    else if (role === 'teacher') location.href = '/teacher.html';
    else if (role === 'parent') location.href = '/parent.html';
    else location.href = '/school.html';
  }

  async function init() {
    try {
      const x = await Arix.auth('me', {});
      if (x.user.role !== 'student') { goRole(x.user.role); return; }
      me = x.user; school = x.school;
      await shell();
    } catch (err) {
      if (me) {
        app.innerHTML = `<main class="auth-wrap"><section class="card auth-card"><div class="eyebrow">STUDENT &amp; FAMILY</div><h1>Could not finish loading</h1><p>${Arix.esc(err?.message || 'Please retry opening your progress workspace.')}</p><div class="form-actions"><button class="btn" id="student-retry">Try again</button><button class="btn secondary" id="student-signout">Sign out</button></div></section></main>`;
        document.getElementById('student-retry')?.addEventListener('click', () => shell().catch(e => Arix.toast(e?.message || 'Retry failed.', 'error')));
        document.getElementById('student-signout')?.addEventListener('click', Arix.signOut);
      } else {
        loginScreen();
      }
    }
  }

  function loginScreen() {
    app.innerHTML = `<header class="topbar"><a class="brand" href="${document.documentElement.classList.contains('is-mobile-shell')?'/mschool.html?choose=1':'/school.html?choose=1'}"><span class="brand-mark">A</span><span>ArixSchool<small>Student &amp; family</small></span></a><a class="btn secondary small-btn" href="${document.documentElement.classList.contains('is-mobile-shell')?'/mschool.html?choose=1':'/school.html?choose=1'}">Switch role</a></header>
      <main class="auth-wrap"><div class="card auth-card" style="max-width:520px">
        <div class="eyebrow">STUDENT &amp; FAMILY ACCESS</div>
        <h1 style="font-size:31px">Your learning, in view.</h1>
        <p>Use the unique student ID and password shared by your school. Parents and guardians can use the same student access or their family account.</p>
        <form id="student-login" style="margin-top:22px">
          <div class="field"><label for="stu-id">Student ID</label><input id="stu-id" name="identifier" required autocomplete="username" autocapitalize="characters" placeholder="ARX-STU-…"></div>
          <div class="field" style="margin-top:14px"><label for="stu-pw">Password</label><input id="stu-pw" name="password" type="password" required autocomplete="current-password" maxlength="128" placeholder="Your password"></div>
          <div class="form-actions"><button class="btn" type="submit">Open progress report</button></div>
        </form>
        <div class="notice" style="margin-top:18px">Need help getting access? Contact your teacher or school office.</div>
      </div></main>`;
    document.getElementById('student-login').onsubmit = async e => {
      e.preventDefault();
      const f = e.currentTarget;
      Arix.setBusy(f, true, 'Signing in…');
      try {
        await Arix.auth('login', { identifier: f.identifier.value.trim(), password: f.password.value });
        const x = await Arix.auth('me', {});
        if (x.user.role !== 'student') { goRole(x.user.role); return; }
        me = x.user; school = x.school;
        await shell();
      } catch (err) {
        Arix.toast(err.message, 'error');
      } finally {
        Arix.setBusy(f, false);
      }
    };
  }

  async function shell() {
    dash = (await Arix.api('dashboard', {})).data;
    app.innerHTML = Arix.navShell({ school, user: me, items: nav, active: activeView, roleLabel: 'Student & family' });
    app.querySelectorAll('[data-nav]').forEach(b => b.addEventListener('click', () => show(b.dataset.nav)));
    document.getElementById('sign-out').addEventListener('click', Arix.signOut);
    if (dash?.counts?.unreadNotifications != null) {
      Arix.updateNotificationBadge(dash.counts.unreadNotifications);
    }
    Arix.initNotifications('student');
    await show(activeView);
  }

  function head(title, sub) {
    return `<div class="view-head"><div><div class="eyebrow">STUDENT &amp; FAMILY</div><h1>${Arix.esc(title)}</h1><p>${Arix.esc(sub)}</p></div><span class="pill">Your progress, clearly</span></div>`;
  }

  function metric(label, value, foot) {
    return `<div class="card metric"><div class="metric-label">${Arix.esc(label)}</div><div class="metric-value">${Arix.esc(value ?? '—')}</div><div class="metric-foot">${Arix.esc(foot || 'Based on submitted records')}</div></div>`;
  }

  function attendanceStats() {
    const rows = dash.attendance || [];
    const total = rows.length;
    const attended = rows.filter(a => ['present', 'late'].includes(a.status)).length;
    return { rows, total, attended, rate: total ? Math.round(attended / total * 100) : null };
  }

  function scoreStats() {
    const scores = dash.scores || [];
    const valid = scores.filter(s => s.assessment && Number(s.assessment.total_marks) > 0);
    return {
      scores: valid,
      count: valid.length,
      average: valid.length ? Math.round(valid.reduce((x, s) => x + Number(s.obtained_marks) / Number(s.assessment.total_marks) * 100, 0) / valid.length) : null
    };
  }

  async function show(id) {
    activeView = id;
    app.querySelectorAll('[data-nav]').forEach(b => b.classList.toggle('active', b.dataset.nav === id));
    const root = document.getElementById('page-view');
    if (id === 'overview') overview(root);
    else if (id === 'updates') updates(root);
    else if (id === 'attendance') attendance(root);
    else if (id === 'results') results(root);
    else if (id === 'remarks') remarks(root);
    else if (id === 'analytics') analytics(root);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function overview(root) {
    const a = attendanceStats(), s = scoreStats(), profile = dash.profile || {}, cls = profile.class, counts = dash.counts || {};
    root.innerHTML = head(`Hello, ${me.fullName.split(/\s+/)[0]}.`, 'Your attendance, marks, studies, library and school updates in one place.') +
      `<div class="grid four">
        ${metric('Attendance rate', a.rate === null ? '—' : `${a.rate}%`, `${a.attended} attended of ${a.total} days`)}
        ${metric('Average score', s.average === null ? '—' : `${s.average}%`, `${s.count} assessments recorded`)}
        ${metric('Library books', counts.activeBooks ?? 0, 'Currently checked out')}
        ${metric('Unread updates', counts.unreadNotifications ?? 0, 'New alerts for you')}
      </div>
      <section class="card" style="margin-top:18px">
        <div class="card-head"><div><h3>Quick School Hub</h3><p class="small">Jump directly to your daily tasks</p></div><div class="view-actions"><button type="button" class="btn small-btn" id="stu-official-rc">Official Report Card</button><button type="button" class="btn secondary small-btn" id="stu-open-updates">All notifications</button></div></div>
        <div class="quick-hub">
          <a class="hub-tile" href="/academics.html?tab=homework"><strong>Homework</strong><span>Assignments &amp; due dates</span></a>
          <a class="hub-tile" href="/timetable.html"><strong>Timetable</strong><span>Daily classes &amp; rooms</span></a>
          <a class="hub-tile" href="/communications.html"><strong>Notices</strong><span>School announcements</span></a>
          <a class="hub-tile" href="/librarian.html"><strong>Library</strong><span>${counts.activeBooks || 0} active book${counts.activeBooks === 1 ? '' : 's'}</span></a>
          <a class="hub-tile" href="/fees.html"><strong>Fees</strong><span>${counts.openFees ? `${counts.openFees} pending` : 'Invoices &amp; receipts'}</span></a>
          <a class="hub-tile" href="/documents.html"><strong>Report Cards</strong><span>Published reports &amp; docs</span></a>
        </div>
      </section>
      <div class="grid two" style="margin-top:18px">
        <section class="card"><div class="card-head"><div><h3>Your marks trend</h3><p class="small">Percent scored by assessment</p></div><span class="tag">${s.count} entries</span></div><div id="student-overview-scores"></div></section>
        <section class="card"><div class="card-head"><div><h3>Attendance history</h3><p class="small">Present and late count as attended</p></div><span class="tag">${a.total} days recorded</span></div><div id="student-overview-attendance"></div></section>
      </div>
      <div class="grid two" style="margin-top:18px">
        <section class="card"><div class="card-head"><div><h3>Student details</h3><p class="small">Contact the school office if something needs updating.</p></div></div>
          <div class="credential-box">
            <div class="credential-row"><span>Student ID</span><strong>${Arix.esc(me.loginId)}</strong></div>
            <div class="credential-row"><span>Class</span><strong>${Arix.esc(cls ? `${cls.name}${cls.section ? ` · ${cls.section}` : ''}` : '—')}</strong></div>
            <div class="credential-row"><span>House</span><strong>${Arix.esc(profile.house || '—')}</strong></div>
            <div class="credential-row"><span>Date of birth</span><strong>${Arix.dateDisplay(profile.date_of_birth)}</strong></div>
          </div>
        </section>
        <section class="card"><div class="card-head"><div><h3>Latest teacher notes</h3><p class="small">Feedback to help you grow.</p></div><button type="button" class="btn secondary small-btn" data-open="remarks">View all</button></div><div id="latest-notes"></div></section>
      </div>`;

    document.getElementById('stu-open-updates').addEventListener('click', () => show('updates'));
    document.getElementById('stu-official-rc')?.addEventListener('click', () => {
      if (window.ArixReportCard) ArixReportCard.openForSelf({ studentId: me.id, studentName: me.fullName, school, role: 'student' });
    });
    Arix.barChart('student-overview-scores', s.scores.slice().sort((x, y) => String(x.assessment.assessment_date).localeCompare(String(y.assessment.assessment_date))).slice(-8).map(x => ({ label: x.assessment.name, value: Math.round(Number(x.obtained_marks) / Number(x.assessment.total_marks) * 100) })), { max: 100, suffix: '%' });
    const byDate = new Map();
    a.rows.forEach(x => {
      const d = byDate.get(x.attendance_date) || { total: 0, present: 0 };
      d.total++;
      if (['present', 'late'].includes(x.status)) d.present++;
      byDate.set(x.attendance_date, d);
    });
    Arix.lineChart('student-overview-attendance', [...byDate].sort((x, y) => x[0].localeCompare(y[0])).slice(-14).map(([date, x]) => ({ label: date.slice(5), value: Math.round(x.present / x.total * 100) })), { min: 0, max: 100, suffix: '%' });
    const noteRows = (dash.remarks || []).slice(0, 3);
    document.getElementById('latest-notes').innerHTML = noteRows.length
      ? `<div class="notice-list">${noteRows.map(n => `<div class="note-item"><div class="note-meta"><span class="tag">${Arix.esc(n.category)}</span><span>${Arix.dateDisplay(n.created_at)}</span></div>${n.assessment ? `<div class="tiny muted">Linked to ${Arix.esc(n.assessment.name)} · ${Arix.esc(n.assessment.subject || 'Subject')}</div>` : ''}<p>${Arix.esc(n.note)}</p></div>`).join('')}</div>`
      : Arix.empty('No notes yet', 'Teacher feedback will appear here when shared.');
    root.querySelector('[data-open="remarks"]').addEventListener('click', () => show('remarks'));
  }

  function updates(root) {
    root.innerHTML = head('Your school updates', 'Automatic notifications for attendance, marks, homework, library, fees and school notices.') +
      `<section class="card"><div id="student-notif-panel"></div></section>`;
    Arix.renderNotificationsPanel('student-notif-panel');
  }

  function attendance(root) {
    const a = attendanceStats();
    root.innerHTML = head('Attendance', 'A dated record of attendance submitted by your school.') +
      `<div class="grid three">${metric('Attendance rate', a.rate === null ? '—' : `${a.rate}%`, 'Present + late as attended')}${metric('Days attended', a.attended, 'Recorded present or late')}${metric('Records', a.total, 'Total dates recorded')}</div>
      <section class="card" style="margin-top:18px"><div class="card-head"><div><h3>Attendance history</h3><p class="small">Most recent dates first.</p></div><button type="button" class="btn secondary small-btn" id="export-attendance">Export CSV</button></div>${a.rows.length ? `<div class="table-wrap"><table><thead><tr><th>Date</th><th>Status</th><th>Meaning</th></tr></thead><tbody>${a.rows.slice().sort((x, y) => y.attendance_date.localeCompare(x.attendance_date)).map(r => `<tr><td>${Arix.dateDisplay(r.attendance_date)}</td><td><span class="tag ${r.status === 'present' ? 'green' : r.status === 'absent' ? 'red' : r.status === 'late' ? 'amber' : ''}">${Arix.esc(r.status)}</span></td><td>${r.status === 'present' ? 'Present for the day' : r.status === 'late' ? 'Marked late' : r.status === 'excused' ? 'Absence marked as excused' : 'Marked absent'}</td></tr>`).join('')}</tbody></table></div>` : Arix.empty('Attendance is not available yet', 'Your attendance history will appear after the school records it.')}</section>`;
    document.getElementById('export-attendance').addEventListener('click', () => Arix.downloadCsv('my-attendance.csv', [['Date', 'Status'], ...a.rows.map(r => [r.attendance_date, r.status])]));
  }

  function results(root) {
    const s = scoreStats();
    root.innerHTML = head('Tests & exams', 'Review your subject marks, totals and the feedback attached to your assessments.') +
      `<div class="grid three">${metric('Average score', s.average === null ? '—' : `${s.average}%`, 'Across recorded assessments')}${metric('Score entries', s.count, 'Assessments with a mark entered')}${metric('Subjects represented', new Set(s.scores.map(x => x.assessment.subject)).size, 'Based on records submitted')}</div>
      <section class="card" style="margin-top:18px"><div class="card-head"><div><h3>Your results</h3><p class="small">Marks shown as obtained / total. Your latest records appear first.</p></div><div class="view-actions"><button type="button" class="btn small-btn" id="stu-results-rc">Official Report Card</button><button type="button" class="btn secondary small-btn" id="export-results">Export CSV</button></div></div>${s.scores.length ? `<div class="table-wrap"><table><thead><tr><th>Assessment</th><th>Subject</th><th>Date</th><th>Marks</th><th>Percentage</th><th>Feedback</th></tr></thead><tbody>${s.scores.slice().sort((x, y) => String(y.assessment.assessment_date).localeCompare(String(x.assessment.assessment_date))).map(x => { const pct = Math.round(Number(x.obtained_marks) / Number(x.assessment.total_marks) * 100); return `<tr><td><span class="td-main">${Arix.esc(x.assessment.name)}</span><span class="td-sub">${Arix.esc(x.assessment.assessment_type)}</span></td><td>${Arix.esc(x.assessment.subject || '—')}</td><td>${Arix.dateDisplay(x.assessment.assessment_date)}</td><td><b>${Arix.esc(x.obtained_marks)} / ${Arix.esc(x.assessment.total_marks)}</b></td><td><span class="tag ${pct >= 75 ? 'green' : pct < 40 ? 'amber' : ''}">${pct}%</span></td><td>${Arix.esc(x.score_remarks || '—')}</td></tr>`; }).join('')}</tbody></table></div>` : Arix.empty('No assessment results yet', 'Once tests or exams are entered, your subject-wise results will appear here.')}</section>`;
    document.getElementById('stu-results-rc')?.addEventListener('click', () => {
      if (window.ArixReportCard) ArixReportCard.openForSelf({ studentId: me.id, studentName: me.fullName, school, role: 'student' });
    });
    document.getElementById('export-results').addEventListener('click', () => Arix.downloadCsv('my-results.csv', [['Assessment', 'Type', 'Subject', 'Date', 'Obtained', 'Total', 'Percent', 'Feedback'], ...s.scores.map(x => [x.assessment.name, x.assessment.assessment_type, x.assessment.subject, x.assessment.assessment_date, x.obtained_marks, x.assessment.total_marks, Math.round(Number(x.obtained_marks) / Number(x.assessment.total_marks) * 100) + '%', x.score_remarks || ''])]));
  }

  function remarks(root) {
    const rows = dash.remarks || [];
    const cats = ['overall', 'strength', 'weakness', 'test', 'exam'];
    root.innerHTML = head('Teacher notes', 'Feedback shared by your teachers about progress, strengths and next steps.') +
      `<div class="grid three">${cats.slice(0, 3).map(c => metric(c[0].toUpperCase() + c.slice(1), rows.filter(x => x.category === c).length, 'Notes in this category')).join('')}</div>
      <section class="card" style="margin-top:18px"><div class="card-head"><div><h3>All feedback</h3><p class="small">Specific feedback can help you decide what to practise next.</p></div></div>${rows.length ? `<div class="notice-list">${rows.map(n => `<article class="note-item"><div class="note-meta"><span class="tag ${n.category === 'strength' ? 'green' : n.category === 'weakness' ? 'amber' : ''}">${Arix.esc(n.category)}</span><span>${Arix.dateDisplay(n.created_at)}</span></div>${n.assessment ? `<div class="tiny muted">Linked to ${Arix.esc(n.assessment.name)} · ${Arix.esc(n.assessment.subject || 'Subject')}</div>` : ''}<p>${Arix.esc(n.note)}</p></article>`).join('')}</div>` : Arix.empty('No teacher notes yet', 'Your feedback will appear here when it is added by the school.')}</section>`;
  }

  function analytics(root) {
    const a = attendanceStats(), s = scoreStats();
    root.innerHTML = head('Your learning analytics', 'Simple trends that help you see what is going well and where to focus next.') +
      `<div class="grid four">${metric('Attendance rate', a.rate === null ? '—' : `${a.rate}%`, 'Present and late')}${metric('Average score', s.average === null ? '—' : `${s.average}%`, 'Assessment mean')}${metric('Highest result', s.scores.length ? `${Math.max(...s.scores.map(x => Math.round(Number(x.obtained_marks) / Number(x.assessment.total_marks) * 100)))}%` : '—', 'Best assessment percentage')}${metric('Subjects', new Set(s.scores.map(x => x.assessment.subject)).size, 'Subjects with marks')}</div>
      <div class="grid two" style="margin-top:18px">
        <section class="card"><div class="card-head"><div><h3>Score trend</h3><p class="small">Each point is one assessment percentage.</p></div></div><div id="student-analytics-score"></div></section>
        <section class="card"><div class="card-head"><div><h3>Attendance trend</h3><p class="small">Daily percentage based on submitted dates.</p></div></div><div id="student-analytics-att"></div></section>
      </div>
      <section class="card" style="margin-top:18px"><div class="card-head"><div><h3>Subject snapshot</h3><p class="small">Average across each subject’s recorded marks.</p></div></div><div id="subject-snapshot"></div></section>`;
    Arix.lineChart('student-analytics-score', s.scores.slice().sort((x, y) => String(x.assessment.assessment_date).localeCompare(String(y.assessment.assessment_date))).map(x => ({ label: x.assessment.name, value: Math.round(Number(x.obtained_marks) / Number(x.assessment.total_marks) * 100) })), { min: 0, max: 100, suffix: '%' });
    const byDate = new Map();
    a.rows.forEach(x => {
      const d = byDate.get(x.attendance_date) || { n: 0, p: 0 };
      d.n++;
      if (['present', 'late'].includes(x.status)) d.p++;
      byDate.set(x.attendance_date, d);
    });
    Arix.lineChart('student-analytics-att', [...byDate].sort((x, y) => x[0].localeCompare(y[0])).map(([k, v]) => ({ label: k.slice(5), value: Math.round(v.p / v.n * 100) })), { min: 0, max: 100, suffix: '%' });
    const subj = new Map();
    s.scores.forEach(x => {
      const key = x.assessment.subject || 'Subject';
      const v = subj.get(key) || { sum: 0, count: 0 };
      v.sum += Number(x.obtained_marks) / Number(x.assessment.total_marks) * 100;
      v.count++;
      subj.set(key, v);
    });
    document.getElementById('subject-snapshot').innerHTML = subj.size
      ? `<div class="grid two">${[...subj].map(([name, v]) => { const n = Math.round(v.sum / v.count); return `<div class="note-item"><div style="display:flex;justify-content:space-between;gap:12px"><strong>${Arix.esc(name)}</strong><span class="tag ${n >= 75 ? 'green' : n < 40 ? 'amber' : ''}">${n}%</span></div><div class="mock-bar" style="margin-top:11px"><span style="width:${n}%;display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#315cf5,#8b9cff)"></span></div><div class="tiny muted" style="margin-top:6px">Based on ${v.count} assessment${v.count === 1 ? '' : 's'}</div></div>`; }).join('')}</div>`
      : Arix.empty('Subject summaries will appear here', 'Results need to be recorded first.');
  }

  init();
})();
