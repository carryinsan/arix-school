'use strict';
(() => {
  const app = document.getElementById('app');
  let me = null, school = null, children = [];
  const esc = value => window.Arix?.esc ? Arix.esc(value) : String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const goRole = role => { location.href = role === 'principal' ? '/principal.html' : role === 'teacher' ? '/teacher.html' : role === 'student' ? '/student.html' : '/parent.html'; };

  async function init() {
    app.dataset.ready = 'loading';
    try {
      const x = await Arix.auth('me', {});
      if (x.user.role !== 'parent') { goRole(x.user.role); return; }
      me = x.user; school = x.school;
      await renderWorkspace();
    } catch (error) { loginScreen(error?.status === 401 ? '' : error?.message || 'Could not open the family workspace.'); }
  }

  function loginScreen(notice = '') {
    app.dataset.ready = '1';
    app.innerHTML = `<header class="topbar"><a class="brand" href="/school.html"><span class="brand-mark">A</span><span>ArixSchool<small>Parent & family</small></span></a><a class="btn secondary small-btn" href="/school.html">Choose workspace</a></header><main class="auth-wrap"><section class="card auth-card" style="max-width:520px"><div class="eyebrow">FAMILY ACCESS</div><h1 style="font-size:31px">One view for your family.</h1><p>Sign in with the family ID and password provided by your school. Every linked child appears together, even across different grades.</p>${notice ? `<div class="notice warning" style="margin-top:16px">${esc(notice)}</div>` : ''}<form id="family-login" style="margin-top:22px"><div class="field"><label for="family-id">Family ID</label><input id="family-id" name="identifier" required autocomplete="username" autocapitalize="characters" placeholder="ARX-PAR-…"></div><div class="field" style="margin-top:14px"><label for="family-password">Password</label><input id="family-password" name="password" type="password" maxlength="128" required autocomplete="current-password" placeholder="Your family password"></div><div class="form-actions"><button type="submit" class="btn">Open family workspace</button></div></form><p class="small muted" style="margin-top:16px">If you need your login details, contact the school office.</p></section></main>`;
    document.getElementById('family-login').onsubmit = async event => {
      event.preventDefault(); const form = event.currentTarget; Arix.setBusy(form, true, 'Signing in…');
      try { await Arix.auth('login', { identifier: form.identifier.value.trim(), password: form.password.value }); const x = await Arix.auth('me', {}); if (x.user.role !== 'parent') { goRole(x.user.role); return; } me=x.user; school=x.school; await renderWorkspace(); }
      catch (error) { Arix.toast(error.message || 'Sign-in failed. Please try again.', 'error'); }
      finally { Arix.setBusy(form, false); }
    };
  }

  async function renderWorkspace() {
    app.dataset.ready = 'loading';
    const result = await Arix.api('dashboard', {});
    children = result.data?.children || [];
    app.innerHTML = `<header class="topbar"><a class="brand" href="/school.html"><span class="brand-mark">A</span><span>ArixSchool<small>Parent & family</small></span></a><div class="view-actions"><a class="btn secondary small-btn" href="/analytics.html">Performance analytics</a><button class="btn secondary small-btn" id="family-sign-out">Sign out</button></div></header><main class="view" style="max-width:1180px;margin:0 auto;padding:clamp(18px,4vw,42px)"><div class="view-head"><div><div class="eyebrow">FAMILY OVERVIEW</div><h1 style="margin-top:8px">Welcome, ${esc(me.fullName || 'family')}</h1><p>${esc(school?.name || 'Your school')} · one secure place for every linked child.</p></div><div class="metric card"><div class="metric-label">Linked children</div><div class="metric-value">${children.length}</div><div class="metric-foot">Across all linked classes</div></div></div><div id="family-children" class="grid two" style="margin-top:20px">${children.length ? children.map(childCard).join('') : Arix.empty('No children linked yet','Ask the school principal to connect your children to this family account.')}</div><section class="card" style="margin-top:20px"><h3>How to read progress</h3><p>Open a child’s performance view for attendance patterns, subject comparisons, assessment history, recent teacher notes and simple explanations of what the numbers mean. A blank record means no entry was recorded, not a zero score.</p></section></main>`;
    app.dataset.ready = '1';
    Arix.initNotifications('parent');
    document.getElementById('family-sign-out').onclick = Arix.signOut;
    document.querySelectorAll('[data-family-performance]').forEach(button => button.onclick = () => { location.href = `/analytics.html?studentId=${encodeURIComponent(button.dataset.familyPerformance)}`; });
  }
  function childCard(child) {
    const cls = child.class ? `${child.class.name}${child.class.section ? ` · ${child.class.section}` : ''}` : 'Class not assigned';
    return `<section class="card family-child"><div class="row" style="align-items:center;gap:14px"><div class="avatar" style="width:54px;height:54px;font-size:19px">${esc((child.full_name||'S').trim().split(/\s+/).slice(0,2).map(x=>x[0]||'').join('').toUpperCase())}</div><div style="min-width:0;flex:1"><h2 style="font-size:20px;margin-bottom:4px">${esc(child.full_name)}</h2><p>${esc(cls)}${child.profile?.roll_no ? ` · Roll ${esc(child.profile.roll_no)}` : ''}</p><p class="small muted">Student ID · ${esc(child.login_id)}</p></div></div><div class="form-actions" style="margin-top:20px"><button type="button" class="btn" data-family-performance="${esc(child.id)}">View performance</button></div></section>`;
  }

  init().catch(error => { app.dataset.ready='1'; app.innerHTML=`<main class="auth-wrap"><section class="card auth-card"><h1>Family workspace unavailable</h1><p>${esc(error?.message || 'Please reload and try again.')}</p><button class="btn" onclick="location.reload()">Try again</button></section></main>`; });
})();
