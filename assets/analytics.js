'use strict';
(() => {
  const app = document.getElementById('app');
  let me, school, classes = [], students = [], currentStudent = null, currentData = null;
  const esc = value => Arix.esc(value);
  const classLabel = c => `${c?.name || 'Class'}${c?.section ? ` · ${c.section}` : ''}`;
  const fmt = n => Number.isFinite(Number(n)) ? `${Math.round(Number(n) * 10) / 10}%` : '—';
  const dateLabel = v => v ? Arix.dateDisplay(v) : '—';
  const sortDate = (a,b) => String(a).localeCompare(String(b));

  async function init() {
    try {
      const auth = await Arix.auth('me', {}); me = auth.user; school = auth.school;
      if (!['principal','teacher','student','parent'].includes(me.role)) { location.href='/school.html'; return; }
      const bootstrap = await Arix.api('workspace_bootstrap', {});
      classes = bootstrap.classes || []; students = bootstrap.students || [];
      if (me.role === 'student') students = students.filter(s => s.id === me.id);
      renderShell(); renderFilters();
    } catch (error) {
      if (error?.status === 401) { location.href='/school.html'; return; }
      showFatal(error?.message || 'The performance workspace could not be loaded.');
    }
  }

  function renderShell() {
    const workspace = me.role === 'principal' ? '/principal.html' : me.role === 'teacher' ? '/teacher.html' : me.role === 'parent' ? '/parent.html' : '/student.html';
    app.innerHTML = `<header class="topbar analytics-topbar"><a class="brand" href="${workspace}"><span class="brand-mark">A</span><span>ArixSchool<small>Student performance</small></span></a><div class="view-actions"><a class="btn secondary small-btn" href="${workspace}">Back to workspace</a>${me.role==='principal'?'<a class="btn secondary small-btn" href="/admin.html">Admin tools</a>':''}<button class="btn secondary small-btn" id="analytics-sign-out">Sign out</button></div></header><main class="view" style="max-width:1320px;margin:0 auto;padding:clamp(16px,3vw,36px)"><div class="view-head"><div><div class="eyebrow">PERFORMANCE STUDIO</div><h1 style="margin-top:8px">Progress, made clear.</h1><p>Understand attendance, assessments, subject strengths and where a little extra support may help.</p></div><div class="view-actions">${["principal","teacher"].includes(me.role)?'<button class="btn" id="analytics-report-card">Official Report Card</button>':""}<button class="btn secondary" id="analytics-print">Print / save PDF</button><button class="btn secondary" id="analytics-export">Export summary CSV</button></div></div><section class="card" style="margin-top:18px"><div class="filter-row analytics-toolbar" id="analytics-filters"></div><p id="analytics-status" class="small muted" style="margin-top:12px">Choose one student, then view performance.</p></section><div id="analytics-report" aria-live="polite"></div></main>`;
    document.getElementById('analytics-sign-out').onclick = Arix.signOut;
    document.getElementById('analytics-report-card')?.addEventListener('click', () => {
      if (!window.ArixReportCard) { Arix.toast('Report card engine is unavailable. Reload and retry.', 'error'); return; }
      const sid = currentStudent?.id || document.getElementById('analytics-student')?.value || '';
      const cid = currentStudent?.profile?.class_id || currentStudent?.class?.id || document.getElementById('analytics-class')?.value || '';
      ArixReportCard.openModal({ classes, students, school, role: me.role, defaultClassId: cid, defaultStudentId: sid });
    });
    document.getElementById('analytics-print').onclick = () => window.print();
    document.getElementById('analytics-export').onclick = exportCsv;
    document.querySelector('.analytics-topbar').querySelectorAll('a').forEach(a => a.addEventListener('click', () => {}));
  }

  function renderFilters() {
    const slot = document.getElementById('analytics-filters');
    const requested = new URLSearchParams(location.search).get('studentId');
    const selectedStudent = students.some(s=>s.id===requested) ? requested : (me.role==='student' ? me.id : '');
    let controls = '';
    if (me.role === 'principal' || me.role === 'teacher') {
      controls += `<div class="field"><label for="analytics-class">Class (optional)</label><select id="analytics-class"><option value="">All accessible classes</option>${classes.map(c=>`<option value="${esc(c.id)}">${esc(classLabel(c))}</option>`).join('')}</select></div>`;
    }
    controls += `<div class="field"><label for="analytics-student">${me.role==='parent'?'Choose a child':me.role==='student'?'Student':'Choose one student'}</label><select id="analytics-student" ${me.role==='student'?'disabled':''}><option value="">Select a student</option>${students.map(s=>`<option value="${esc(s.id)}" ${s.id===selectedStudent?'selected':''}>${esc(s.full_name)}${s.class?` · ${esc(classLabel(s.class))}`:''} · ${esc(s.login_id)}</option>`).join('')}</select></div>`;
    controls += `<button class="btn" id="view-performance">View performance</button>`;
    slot.innerHTML = controls;
    const classSelect = document.getElementById('analytics-class');
    classSelect?.addEventListener('change', () => {
      const classId=classSelect.value; const select=document.getElementById('analytics-student');
      const eligible=students.filter(s=>!classId||s.profile?.class_id===classId);
      select.innerHTML=`<option value="">Select a student</option>${eligible.map(s=>`<option value="${esc(s.id)}">${esc(s.full_name)} · ${esc(s.login_id)}</option>`).join('')}`;
      if (eligible.length===1) select.value=eligible[0].id;
      document.getElementById('analytics-status').textContent='Choose one student, then view performance.';
    });
    document.getElementById('view-performance').onclick = loadStudent;
    if (selectedStudent) loadStudent();
  }

  async function loadStudent() {
    const studentId=document.getElementById('analytics-student')?.value;
    const classId=document.getElementById('analytics-class')?.value;
    const report=document.getElementById('analytics-report');
    if(!studentId){Arix.toast('Choose one student to view performance.','error');return;}
    // The API enforces role-specific student access; the browser selection is not a security boundary.
    document.getElementById('view-performance').disabled=true;
    document.getElementById('analytics-status').textContent='Loading this student’s records…';
    report.innerHTML='<section class="card analytics-section"><div class="empty"><strong>Preparing the performance summary…</strong><p>This view combines attendance, assessments and teacher notes.</p></div></section>';
    try {
      const payload={studentId}; if(classId)payload.classId=classId;
      const result=await Arix.api('records',payload); currentStudent=(result.data.students||[]).find(s=>s.id===studentId)||students.find(s=>s.id===studentId)||null; currentData=result.data;
      if(!currentStudent) throw new Error('Student details were not returned. Refresh the page and try again.');
      renderReport(currentStudent,currentData);
      document.getElementById('analytics-status').textContent=`Showing ${currentStudent.full_name} · ${classLabel(currentStudent.class)} · updated from saved school records.`;
    } catch(error) { report.innerHTML=`<section class="card analytics-section"><div class="notice warning">${esc(error.message||'Could not load this student’s records.')}</div></section>`;document.getElementById('analytics-status').textContent='The report could not be loaded.'; }
    finally { document.getElementById('view-performance').disabled=false; }
  }

  function renderReport(student,data) {
    const att=data.attendance||[]; const scores=(data.scores||[]).filter(s=>s.assessment&&Number(s.assessment.total_marks)>0).map(s=>({...s, percent:Number(s.obtained_marks)/Number(s.assessment.total_marks)*100}));
    const remarks=data.remarks||[];
    const attended=att.filter(x=>['present','late'].includes(String(x.status).toLowerCase())).length;
    const absent=att.filter(x=>x.status==='absent').length, late=att.filter(x=>x.status==='late').length, excused=att.filter(x=>x.status==='excused').length;
    const attendanceRate=att.length?attended/att.length*100:null;
    const average=scores.length?scores.reduce((sum,x)=>sum+x.percent,0)/scores.length:null;
    const orderedScores=[...scores].sort((a,b)=>sortDate(a.assessment.assessment_date,b.assessment.assessment_date));
    const latestMean=mean(orderedScores.slice(-3).map(x=>x.percent)), earlierMean=mean(orderedScores.slice(-6,-3).map(x=>x.percent));
    const change=latestMean!==null&&earlierMean!==null?latestMean-earlierMean:null;
    const subjectMap=new Map(); scores.forEach(s=>{const name=s.assessment.subject||'Subject';const e=subjectMap.get(name)||{name,n:0,sum:0,latestDate:''};e.n++;e.sum+=s.percent;if(s.assessment.assessment_date>e.latestDate)e.latestDate=s.assessment.assessment_date;subjectMap.set(name,e)});
    const subjects=[...subjectMap.values()].map(s=>({...s,average:s.sum/s.n})).sort((a,b)=>b.average-a.average);
    const attendanceMonths=groupAttendanceByMonth(att);
    const assessmentRows=[...scores].sort((a,b)=>sortDate(b.assessment.assessment_date,a.assessment.assessment_date)).slice(0,40);
    const insights=buildInsights({attendanceRate,attended,absent,late,excused,average,change,subjects,attCount:att.length,scoreCount:scores.length});
    const cls=student.class?classLabel(student.class):'Class not assigned';
    document.getElementById('analytics-report').innerHTML=`
      <section class="card analytics-section"><div class="row" style="gap:16px;align-items:center;flex-wrap:wrap"><div class="avatar" style="width:58px;height:58px;font-size:22px">${esc((student.full_name||'S').trim().split(/\s+/).slice(0,2).map(x=>x[0]||'').join('').toUpperCase())}</div><div style="flex:1;min-width:180px"><div class="eyebrow">INDIVIDUAL LEARNER REPORT</div><h2 style="font-size:25px;margin:4px 0">${esc(student.full_name)}</h2><p>${esc(cls)}${student.profile?.roll_no?` · Roll ${esc(student.profile.roll_no)}`:''} · Student ID ${esc(student.login_id)}</p></div><div class="analytics-legend"><span class="tag">${scores.length} scored assessments</span><span class="tag">${att.length} attendance entries</span></div></div></section>
      <section class="analytics-kpis analytics-section">${metric('Attendance',attendanceRate===null?'—':fmt(attendanceRate),`${attended} attended / ${att.length} recorded`)}${metric('Average score',average===null?'—':fmt(average),`${scores.length} scored entries; each assessment weighted equally`)}${metric('Assessments',scores.length,`${new Set(scores.map(s=>s.assessment.id)).size} distinct assessments`)}${metric('Recent score trend',change===null?'—':`${change>0?'+':''}${Math.round(change)} pts`,change===null?'More scores are needed to show a trend':change>=5?'Recent results are rising':change<=-5?'Recent results dipped; a check-in may help':'Recent results are broadly steady')}</section>
      <div class="grid two analytics-section"><section class="card"><div class="card-head"><div><h3>Attendance over time</h3><p class="small">Monthly share of recorded days marked Present or Late.</p></div></div><div id="analytics-attendance-chart"></div><div class="analytics-legend" style="margin-top:12px"><span class="tag green">Present / Late: ${attended}</span><span class="tag red">Absent: ${absent}</span><span class="tag">Excused: ${excused}</span></div><p class="small muted" style="margin-top:12px">Attendance is based on recorded entries only. Unmarked dates are not counted as absences.</p></section><section class="card"><div class="card-head"><div><h3>Assessment trend</h3><p class="small">Percentage earned in each recorded assessment, ordered by date.</p></div></div><div id="analytics-score-chart"></div><div class="analytics-callout" style="margin-top:12px"><strong>What this means</strong><p class="small" style="margin-bottom:0">The line helps show direction over time. Individual assessments may have different difficulty and total marks, so read it alongside the subject summary.</p></div></section></div>
      <div class="grid two analytics-section"><section class="card"><div class="card-head"><div><h3>Subject strengths & opportunities</h3><p class="small">Average percentage from recorded assessments in each subject.</p></div></div>${subjects.length?subjects.map((s,i)=>`<div class="analytics-subject-row"><div><strong>${esc(s.name)}</strong><div class="tiny muted">${s.n} score${s.n===1?'':'s'}</div></div><div class="analytics-track" aria-label="${esc(s.name)} average ${Math.round(s.average)} percent"><span style="width:${Math.max(0,Math.min(100,s.average))}%"></span></div><strong style="text-align:right">${fmt(s.average)}</strong></div>`).join(''):Arix.empty('No subject averages yet','Once marks are saved, subject-by-subject averages will appear here.')}</section><section class="card"><div class="card-head"><div><h3>Simple takeaways</h3><p class="small">A friendly interpretation of the available records.</p></div></div>${insights.map(x=>`<div class="analytics-insight"><strong>${esc(x.title)}</strong><p style="margin-bottom:0">${esc(x.body)}</p></div>`).join('')}</section></div>
      <section class="card analytics-section"><div class="card-head"><div><h3>Assessment history</h3><p class="small">Recent scores, totals and percentages. No entry is treated as a zero score.</p></div></div>${assessmentRows.length?`<div class="table-wrap"><table><thead><tr><th>Date</th><th>Assessment</th><th>Subject</th><th>Score</th><th>Progress</th><th>Feedback</th></tr></thead><tbody>${assessmentRows.map(s=>`<tr><td>${dateLabel(s.assessment.assessment_date)}</td><td><span class="td-main">${esc(s.assessment.name)}</span><span class="td-sub">${esc(s.assessment.assessment_type||'Assessment')}</span></td><td>${esc(s.assessment.subject||'Subject')}</td><td>${esc(s.obtained_marks)} / ${esc(s.assessment.total_marks)}</td><td><strong>${fmt(s.percent)}</strong></td><td>${esc(s.score_remarks||'—')}</td></tr>`).join('')}</tbody></table></div>`:Arix.empty('No marks recorded yet','Results will appear here once the school has saved a test or exam score.')}</section>
      <section class="card analytics-section"><div class="card-head"><div><h3>Teacher notes & guidance</h3><p class="small">The most recently saved remarks for this student.</p></div></div>${remarks.length?`<div class="grid two">${[...remarks].sort((a,b)=>sortDate(b.created_at,a.created_at)).slice(0,24).map(r=>`<article class="note-item"><div class="note-meta"><span class="tag">${esc(categoryLabel(r.category))}</span><span>${dateLabel(String(r.created_at||'').slice(0,10))}</span></div><p style="white-space:pre-wrap;margin-top:10px">${esc(r.note)}</p>${r.assessment?`<div class="tiny muted">${esc(r.assessment.name)}</div>`:''}</article>`).join('')}</div>`:Arix.empty('No teacher notes yet','Encouragement and practical next steps added by the school will appear here.')}</section>
      <p class="small muted analytics-section">This summary describes recorded school data. It is a support tool, not a diagnosis or a fixed label. Missing marks and unmarked attendance dates remain missing.</p>`;
    Arix.lineChart('analytics-attendance-chart',attendanceMonths.map(x=>({label:x.label,value:x.rate})),{min:0,max:100,suffix:'%'});
    Arix.lineChart('analytics-score-chart',orderedScores.slice(-24).map(s=>({label:`${s.assessment.name} · ${String(s.assessment.assessment_date||'').slice(5)}`,value:Math.round(s.percent)})),{min:0,max:100,suffix:'%'});
  }

  function groupAttendanceByMonth(attendance) {
    const map=new Map(); attendance.forEach(a=>{const month=String(a.attendance_date||'').slice(0,7);if(!/^\d{4}-\d{2}$/.test(month))return;const v=map.get(month)||{month,total:0,attended:0};v.total++;if(['present','late'].includes(a.status))v.attended++;map.set(month,v)});
    return [...map.values()].sort((a,b)=>a.month.localeCompare(b.month)).slice(-12).map(v=>({label:v.month,value:v.attended/Math.max(v.total,1)*100,rate:Math.round(v.attended/Math.max(v.total,1)*100)}));
  }
  function buildInsights(x) {
    const out=[];
    if(x.attCount===0)out.push({title:'Attendance data is not available yet',body:'No attendance entries were found. Ask the school whether attendance has been recorded for this period.'});
    else if(x.attendanceRate>=95)out.push({title:'A strong attendance routine',body:`${Math.round(x.attendanceRate)}% of recorded days were marked Present or Late. Keep supporting this consistent routine.`});
    else if(x.attendanceRate<80)out.push({title:'Attendance may be affecting learning continuity',body:`${Math.round(x.attendanceRate)}% of recorded days were marked Present or Late, with ${x.absent} absences recorded. It may help to discuss any barriers with the school.`});
    else out.push({title:'Attendance is in a middle range',body:`${Math.round(x.attendanceRate)}% of recorded days were marked Present or Late. Reviewing the missed days can help identify patterns.`});
    if(x.average===null)out.push({title:'More assessment records are needed',body:'There are no scored assessments to compare yet. Missing entries are left blank rather than treated as zero.'});
    else out.push({title:'Overall assessment picture',body:`The average across ${x.scoreCount} recorded scores is ${Math.round(x.average)}%. Each score contributes equally to this simple summary, regardless of total marks.`});
    if(x.change!==null)out.push({title:x.change>=5?'Recent scores have moved up':x.change<=-5?'Recent scores have softened':'Recent scores are broadly steady',body:`The latest group of up to three scored assessments differs by ${x.change>0?'+':''}${Math.round(x.change)} percentage points from the preceding group. Use this as a conversation starter, not a final judgement.`});
    if(x.subjects.length){const top=x.subjects[0],low=x.subjects[x.subjects.length-1];if(x.subjects.length===1)out.push({title:'Build a broader picture',body:`Only ${top.name} has recorded marks so far. Add marks in other subjects to see a more balanced picture.`});else out.push({title:'A subject to celebrate and one to review',body:`${top.name} is currently strongest in the recorded results at ${Math.round(top.average)}%. ${low.name} is lower at ${Math.round(low.average)}%; asking what practice or explanation would help may be useful.`});}
    return out;
  }
  function metric(label,value,foot){return `<article class="card metric"><div class="metric-label">${esc(label)}</div><div class="metric-value">${esc(value)}</div><div class="metric-foot">${esc(foot)}</div></article>`;}
  function mean(values){return values.length?values.reduce((a,b)=>a+b,0)/values.length:null;}
  function categoryLabel(s){return ({overall:'Overall remark',strength:'Strength',weakness:'Area to develop',test:'Test feedback',exam:'Exam feedback'})[s]||'Teacher note';}
  function exportCsv(){
    if(!currentStudent||!currentData){Arix.toast('View a student’s performance first.','error');return;}
    const rows=[['Student',currentStudent.full_name],['Student ID',currentStudent.login_id],['Class',classLabel(currentStudent.class)],['Attendance entries',currentData.attendance?.length||0],['Attendance status','Date','Status'],...(currentData.attendance||[]).map(a=>['',a.attendance_date,a.status]),[],['Assessment','Date','Subject','Obtained','Total','Percent','Remark'],...(currentData.scores||[]).filter(s=>s.assessment).map(s=>[s.assessment.name,s.assessment.assessment_date,s.assessment.subject,s.obtained_marks,s.assessment.total_marks,Math.round(Number(s.obtained_marks)/Math.max(1,Number(s.assessment.total_marks))*100),s.score_remarks||''])];
    Arix.downloadCsv(`arixschool-${String(currentStudent.login_id).toLowerCase()}-performance.csv`,rows);
  }
  function showFatal(message){app.innerHTML=`<main class="auth-wrap"><section class="card auth-card"><h1>Performance workspace unavailable</h1><p>${esc(message)}</p><div class="form-actions"><button type="button" class="btn" id="analytics-reload-btn">Try again</button><a class="btn secondary" href="/school.html">Choose workspace</a></div></section></main>`;document.getElementById("analytics-reload-btn")?.addEventListener("click",()=>location.reload());}
  init();
})();
