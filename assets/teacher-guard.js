'use strict';
window.setTimeout(function () {
  var app = document.getElementById('app');
  if (!app || app.dataset.ready === '1') return;
  app.innerHTML = '<main class="auth-wrap"><section class="card auth-card"><div class="brand"><span class="brand-mark">A</span><span>ArixSchool<small>Teacher workspace</small></span></div><h1 style="margin-top:24px">Workspace taking longer than expected</h1><p>The page could not finish opening. Your records have not been changed by this screen.</p><div class="form-actions"><button type="button" class="btn" id="teacher-guard-reload">Try again</button><a class="btn secondary" href="/school.html">Choose workspace</a></div><p class="small muted" style="margin-top:15px">If this continues, refresh the page or check your internet connection.</p></section></main>';
  var btn = document.getElementById('teacher-guard-reload');
  if (btn) btn.addEventListener('click', function () { window.location.reload(); });
}, 9000);
