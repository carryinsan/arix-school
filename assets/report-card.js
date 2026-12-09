'use strict';
(() => {
  function esc(v) {
    return window.Arix?.esc ? Arix.esc(v) : String(v == null ? '' : v).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function fmtNum(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return '0';
    return num.toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
  }

  function fmtPct(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return '—';
    return `${(Math.round(num * 10) / 10).toFixed(1).replace(/\.0$/, '')}%`;
  }

  function fmtDelta(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return '—';
    const rounded = Math.round(num * 10) / 10;
    const sign = rounded > 0 ? '+' : '';
    return `${sign}${rounded.toFixed(1).replace(/\.0$/, '')}%`;
  }

  function fmtDate(value) {
    if (!value) return '—';
    const str = String(value).slice(0, 10);
    const d = new Date(`${str}T12:00:00`);
    if (Number.isNaN(d.getTime())) return esc(String(value));
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  function fmtMonthKey(ym) {
    if (!/^\d{4}-\d{2}$/.test(ym)) return ym;
    const d = new Date(`${ym}-15T12:00:00`);
    if (Number.isNaN(d.getTime())) return ym;
    return d.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
  }

  function defaultAcademicSession() {
    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth() + 1;
    const startYear = m >= 4 ? y : y - 1;
    return `${startYear}–${String(startYear + 1).slice(-2)}`;
  }

  // Dual 32-bit FNV-1a fallback checksum (used when server-signed HMAC is absent)
  function verificationCode(seed) {
    const str = String(seed || '');
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= (ch + i * 17) & 0xff;
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    const hex = (h1 >>> 0).toString(16).toUpperCase().padStart(8, '0') +
      (h2 >>> 0).toString(16).toUpperCase().padStart(4, '0');
    return `ARX-VER-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
  }

  // Deterministic 13x13 crisp vector 2D institutional verification matrix (zero external deps, 100% CSP safe)
  function buildVerificationMatrixSvg(code) {
    const size = 13;
    const cell = 3.2;
    const pad = 2.4;
    const dim = (size * cell + pad * 2).toFixed(1);
    let bits = [];
    let h = 0x811c9dc5;
    const s = String(code || 'ARIXSCHOOL');
    for (let i = 0; i < 64; i++) {
      h ^= s.charCodeAt(i % s.length) ^ (i * 31);
      h = Math.imul(h, 0x01000193);
      bits.push((h >>> 0) & 1, (h >>> 5) & 1, (h >>> 11) & 1);
    }
    const isFinder = (r, c) => {
      const inTL = r < 4 && c < 4;
      const inTR = r < 4 && c >= size - 4;
      const inBL = r >= size - 4 && c < 4;
      return inTL || inTR || inBL;
    };
    const rects = [];
    // Crisp 3-corner finder squares
    const drawFinder = (r0, c0) => {
      const x = (pad + c0 * cell).toFixed(1);
      const y = (pad + r0 * cell).toFixed(1);
      rects.push(`<rect x="${x}" y="${y}" width="${(3 * cell).toFixed(1)}" height="${(3 * cell).toFixed(1)}" fill="none" stroke="#10203d" stroke-width="1.8"/>`);
      rects.push(`<rect x="${(pad + (c0 + 1) * cell).toFixed(1)}" y="${(pad + (r0 + 1) * cell).toFixed(1)}" width="${cell.toFixed(1)}" height="${cell.toFixed(1)}" fill="#10203d"/>`);
    };
    drawFinder(0, 0);
    drawFinder(0, size - 3);
    drawFinder(size - 3, 0);
    let bi = 0;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (isFinder(r, c)) continue;
        if (bits[bi++ % bits.length]) {
          rects.push(`<rect x="${(pad + c * cell).toFixed(1)}" y="${(pad + r * cell).toFixed(1)}" width="${(cell - 0.3).toFixed(1)}" height="${(cell - 0.3).toFixed(1)}" fill="#10203d"/>`);
        }
      }
    }
    return `<svg class="ver-matrix" viewBox="0 0 ${dim} ${dim}" width="46" height="46" role="img" aria-label="Transcript verification matrix ${esc(code)}"><rect x="0" y="0" width="${dim}" height="${dim}" rx="2" fill="#fff" stroke="#cbd5e1" stroke-width="1"/>${rects.join('')}</svg>`;
  }

  // Inline vector subject performance comparison chart (Student % vs Class Average %)
  function buildSubjectChartSvg(subjectList, showBenchmarks) {
    if (!subjectList || !subjectList.length) return '';
    const rows = subjectList.slice(0, 10);
    const barH = 12;
    const rowGap = 7;
    const rowH = barH + rowGap;
    const leftW = 112;
    const rightW = 46;
    const plotW = 360;
    const topPad = 14;
    const bottomPad = 18;
    const totalW = leftW + plotW + rightW;
    const totalH = topPad + rows.length * rowH + bottomPad;

    const gridLines = [0, 25, 50, 75, 100].map(p => {
      const gx = leftW + (p / 100) * plotW;
      return `<line x1="${gx.toFixed(1)}" y1="${topPad - 3}" x2="${gx.toFixed(1)}" y2="${totalH - bottomPad}" stroke="${p === 33 ? '#e11d48' : '#e2e8f0'}" stroke-width="${p === 0 ? 1.2 : 0.8}" stroke-dasharray="${p === 0 ? '' : '2 2'}"/>
        <text x="${gx.toFixed(1)}" y="${totalH - 5}" text-anchor="middle" fill="#64748b" font-size="7.5" font-family="system-ui,sans-serif">${p}%</text>`;
    }).join('');

    const passX = leftW + 0.33 * plotW;
    const passLine = `<line x1="${passX.toFixed(1)}" y1="${topPad - 3}" x2="${passX.toFixed(1)}" y2="${totalH - bottomPad}" stroke="#d97706" stroke-width="0.9" stroke-dasharray="2 2"/>`;

    const barColor = cls => {
      if (cls === 'excellent') return '#15803d';
      if (cls === 'good') return '#1e42b8';
      if (cls === 'average' || cls === 'pass') return '#b45309';
      return '#b91c1c';
    };

    const bars = rows.map((s, idx) => {
      const y = topPad + idx * rowH;
      const clamped = Math.max(0, Math.min(100, s.pct));
      const bw = (clamped / 100) * plotW;
      const label = s.subject.length > 18 ? `${s.subject.slice(0, 17)}…` : s.subject;
      const avgMarker = showBenchmarks && s.stat && Number.isFinite(s.stat.avg)
        ? (() => {
            const ax = leftW + (Math.max(0, Math.min(100, s.stat.avg)) / 100) * plotW;
            return `<line x1="${ax.toFixed(1)}" y1="${(y - 1.5).toFixed(1)}" x2="${ax.toFixed(1)}" y2="${(y + barH + 1.5).toFixed(1)}" stroke="#b68a2e" stroke-width="2.2"/><circle cx="${ax.toFixed(1)}" cy="${(y + barH / 2).toFixed(1)}" r="2.2" fill="#b68a2e"/>`;
          })()
        : '';
      return `<text x="${leftW - 7}" y="${(y + barH - 2.5).toFixed(1)}" text-anchor="end" fill="#10203d" font-size="8.5" font-weight="700" font-family="system-ui,sans-serif">${esc(label)}</text>
        <rect x="${leftW}" y="${y}" width="${plotW}" height="${barH}" rx="2.5" fill="#f1f5f9"/>
        <rect x="${leftW}" y="${y}" width="${Math.max(2, bw).toFixed(1)}" height="${barH}" rx="2.5" fill="${barColor(s.gm.cls)}"/>
        ${avgMarker}
        <text x="${leftW + plotW + 6}" y="${(y + barH - 2.5).toFixed(1)}" fill="#10203d" font-size="8.5" font-weight="800" font-family="system-ui,sans-serif">${fmtPct(s.pct)}</text>`;
    }).join('');

    return `<div class="rc-chart-box">
      <div class="rc-chart-legend">
        <span><i style="background:#1e42b8"></i> Student Score %</span>
        ${showBenchmarks ? '<span><i style="background:#b68a2e"></i> Class Average Marker</span>' : ''}
        <span><i style="background:#d97706"></i> 33% Pass Threshold</span>
      </div>
      <svg class="rc-chart-svg" viewBox="0 0 ${totalW} ${totalH}" role="img" aria-label="Subject-wise scholastic performance chart">
        ${gridLines}${passLine}${bars}
      </svg>
    </div>`;
  }

  function gradeMeta(pct) {
    const v = Number(pct);
    if (!Number.isFinite(v)) return { grade: '—', gp: null, gpStr: '—', descriptor: 'Pending', pass: null, cls: 'neutral' };
    if (v >= 91) return { grade: 'A1', gp: 10.0, gpStr: '10.0', descriptor: 'Outstanding', pass: true, cls: 'excellent' };
    if (v >= 81) return { grade: 'A2', gp: 9.0, gpStr: '9.0', descriptor: 'Excellent', pass: true, cls: 'excellent' };
    if (v >= 71) return { grade: 'B1', gp: 8.0, gpStr: '8.0', descriptor: 'Very Good', pass: true, cls: 'good' };
    if (v >= 61) return { grade: 'B2', gp: 7.0, gpStr: '7.0', descriptor: 'Good', pass: true, cls: 'good' };
    if (v >= 51) return { grade: 'C1', gp: 6.0, gpStr: '6.0', descriptor: 'Above Average', pass: true, cls: 'average' };
    if (v >= 41) return { grade: 'C2', gp: 5.0, gpStr: '5.0', descriptor: 'Average', pass: true, cls: 'average' };
    if (v >= 33) return { grade: 'D', gp: 4.0, gpStr: '4.0', descriptor: 'Satisfactory', pass: true, cls: 'pass' };
    return { grade: 'E', gp: 0.0, gpStr: '0.0', descriptor: 'Needs Improvement', pass: false, cls: 'support' };
  }

  function attendanceStanding(rate) {
    if (rate === null || rate === undefined) return { label: 'Not Recorded', cls: 'neutral' };
    if (rate >= 95) return { label: 'Exemplary', cls: 'excellent' };
    if (rate >= 85) return { label: 'Regular', cls: 'good' };
    if (rate >= 75) return { label: 'Satisfactory', cls: 'average' };
    return { label: 'Low Attendance', cls: 'support' };
  }

  function modeMeta(mode) {
    if (mode === 'exam') {
      return {
        key: 'exam',
        badge: 'EXAMINATION RESULTS ONLY',
        defaultTitle: 'Official Statement of Examination Marks',
        scopeText: 'Includes formal examination scores only (unit & class tests excluded).'
      };
    }
    if (mode === 'test') {
      return {
        key: 'test',
        badge: 'TEST RESULTS ONLY',
        defaultTitle: 'Continuous Assessment & Unit Test Report',
        scopeText: 'Includes unit, weekly & class test scores only (formal exams excluded).'
      };
    }
    return {
      key: 'both',
      badge: 'EXAMS & TESTS (COMPREHENSIVE)',
      defaultTitle: 'Official Academic Progress & Achievement Report',
      scopeText: 'Includes both formal examinations and continuous assessment tests.'
    };
  }

  function classLabel(c) {
    if (!c) return 'Class';
    return `${c.name}${c.section ? ` · Section ${c.section}` : ''}`;
  }

  function ordinal(n) {
    const s = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  function schoolPrefsKey(schoolCode) {
    return `arix_rc_prefs_${String(schoolCode || 'default').replace(/[^a-z0-9_-]/gi, '')}`;
  }

  function loadSchoolPrefs(schoolCode) {
    try {
      const raw = localStorage.getItem(schoolPrefsKey(schoolCode));
      return raw ? JSON.parse(raw) : {};
    } catch { return {}; }
  }

  function saveSchoolPrefs(schoolCode, prefs) {
    try {
      localStorage.setItem(schoolPrefsKey(schoolCode), JSON.stringify(prefs));
    } catch {}
  }

  // Compute structured student summary records once for both HTML rendering and Class Broadsheet CSV export
  function compileStudentRecords(data, opts = {}) {
    const school = data.school || opts.school || { name: 'ArixSchool', school_code: '' };
    const learners = data.students || [];
    const benchmarks = data.benchmarks || {};
    const subjectStats = benchmarks.subjectStats || {};
    const rankByStudent = benchmarks.rankByStudent || {};
    const serverSignatures = data.serverSignatures || {};
    const mode = modeMeta(opts.assessmentType || data.filters?.assessmentType || 'both');
    const academicSession = (opts.academicSession || '').trim() || defaultAcademicSession();
    const schoolCodeClean = String(school.school_code || 'ARX').replace(/[^A-Z0-9-]/gi, '').toUpperCase();
    const totalClassAssessments = (data.assessments || []).filter(a => Number(a.total_marks) > 0).length;

    return learners.map((st, idx) => {
      const att = (data.attendance || []).filter(a => a.student_id === st.id);
      const presentCount = att.filter(a => a.status === 'present').length;
      const lateCount = att.filter(a => a.status === 'late').length;
      const excusedCount = att.filter(a => a.status === 'excused').length;
      const absentCount = att.filter(a => a.status === 'absent').length;
      const attendedCount = presentCount + lateCount;
      const attendanceRate = att.length ? Math.round((attendedCount / att.length) * 1000) / 10 : null;
      const punctualityRate = attendedCount ? Math.round((presentCount / attendedCount) * 1000) / 10 : null;
      const attStand = attendanceStanding(attendanceRate);

      const monthMap = new Map();
      for (const a of att) {
        const ym = String(a.attendance_date || '').slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(ym)) continue;
        const cur = monthMap.get(ym) || { ym, total: 0, attended: 0 };
        cur.total += 1;
        if (a.status === 'present' || a.status === 'late') cur.attended += 1;
        monthMap.set(ym, cur);
      }
      const monthlyAtt = [...monthMap.values()].sort((a, b) => a.ym.localeCompare(b.ym)).slice(-6);

      const scores = (data.scores || []).filter(sc => sc.student_id === st.id && sc.assessment && Number(sc.assessment.total_marks) > 0);
      const examScores = scores.filter(sc => String(sc.assessment.assessment_type || '').toLowerCase() === 'exam');
      const testScores = scores.filter(sc => String(sc.assessment.assessment_type || '').toLowerCase() === 'test');

      const totalObtained = scores.reduce((sum, sc) => sum + (Number(sc.obtained_marks) || 0), 0);
      const totalMax = scores.reduce((sum, sc) => sum + (Number(sc.assessment.total_marks) || 0), 0);
      const overallPct = totalMax > 0 ? Math.round((totalObtained / totalMax) * 1000) / 10 : null;
      const overallGrade = gradeMeta(overallPct);

      const examObt = examScores.reduce((s, sc) => s + (Number(sc.obtained_marks) || 0), 0);
      const examMax = examScores.reduce((s, sc) => s + (Number(sc.assessment.total_marks) || 0), 0);
      const examPct = examMax > 0 ? Math.round((examObt / examMax) * 1000) / 10 : null;

      const testObt = testScores.reduce((s, sc) => s + (Number(sc.obtained_marks) || 0), 0);
      const testMax = testScores.reduce((s, sc) => s + (Number(sc.assessment.total_marks) || 0), 0);
      const testPct = testMax > 0 ? Math.round((testObt / testMax) * 1000) / 10 : null;

      const subjectMap = new Map();
      scores.forEach(sc => {
        const a = sc.assessment;
        const name = a.subject || 'Subject';
        const isExam = String(a.assessment_type || '').toLowerCase() === 'exam';
        const cur = subjectMap.get(name) || {
          subject: name, obtained: 0, total: 0, count: 0,
          examObt: 0, examMax: 0, examCount: 0,
          testObt: 0, testMax: 0, testCount: 0
        };
        const o = Number(sc.obtained_marks) || 0;
        const t = Number(a.total_marks) || 0;
        cur.obtained += o;
        cur.total += t;
        cur.count += 1;
        if (isExam) { cur.examObt += o; cur.examMax += t; cur.examCount += 1; }
        else { cur.testObt += o; cur.testMax += t; cur.testCount += 1; }
        subjectMap.set(name, cur);
      });

      const subjectList = [...subjectMap.values()]
        .map(v => {
          const pct = v.total > 0 ? Math.round((v.obtained / v.total) * 1000) / 10 : 0;
          const gm = gradeMeta(pct);
          const stat = subjectStats[v.subject] || null;
          const delta = stat && Number.isFinite(stat.avg) ? Math.round((pct - stat.avg) * 10) / 10 : null;
          return { ...v, pct, gm, stat, delta };
        })
        .sort((a, b) => a.subject.localeCompare(b.subject));

      const passedSubjects = subjectList.filter(s => s.pct >= 33).length;
      const failedSubjects = subjectList.length - passedSubjects;
      const distinctionSubjects = subjectList.filter(s => s.pct >= 75).length;
      const cgpaValues = subjectList.map(s => s.gm.gp).filter(v => Number.isFinite(v));
      const cgpa = cgpaValues.length ? (Math.round((cgpaValues.reduce((a, b) => a + b, 0) / cgpaValues.length) * 100) / 100).toFixed(2) : null;
      const rankInfo = rankByStudent[st.id] || null;

      // Cross-subject consistency (standard deviation of subject %)
      let consistencyLabel = 'Pending';
      let consistencyCls = 'neutral';
      if (subjectList.length >= 2) {
        const mean = subjectList.reduce((a, b) => a + b.pct, 0) / subjectList.length;
        const variance = subjectList.reduce((a, b) => a + ((b.pct - mean) ** 2), 0) / subjectList.length;
        const std = Math.sqrt(variance);
        if (std <= 8) { consistencyLabel = 'Highly Consistent'; consistencyCls = 'excellent'; }
        else if (std <= 15) { consistencyLabel = 'Balanced'; consistencyCls = 'good'; }
        else { consistencyLabel = 'Variable Across Subjects'; consistencyCls = 'average'; }
      } else if (subjectList.length === 1) {
        consistencyLabel = 'Single Subject';
      }

      const completionRate = totalClassAssessments > 0
        ? Math.min(100, Math.round((scores.length / totalClassAssessments) * 100))
        : null;

      let resultStatus = 'AWAITING MARKS';
      let resultCls = 'neutral';
      let passed = false;
      if (overallPct !== null) {
        if (overallPct >= 33 && failedSubjects === 0) {
          passed = true;
          resultStatus = overallPct >= 75 ? 'PASS WITH DISTINCTION' : 'PASS';
          resultCls = overallPct >= 75 ? 'excellent' : 'good';
        } else {
          resultStatus = 'NEEDS IMPROVEMENT';
          resultCls = 'support';
        }
      }

      const rollVal = st.profile?.roll_no || st.profile?.archived_roll_no || '—';
      const refToken = `${schoolCodeClean}-${academicSession.replace(/[^0-9]/g, '').slice(0, 4) || '2026'}-${String(st.login_id || idx + 1).slice(-5).toUpperCase()}`;
      const verHash = serverSignatures[st.id] || verificationCode(`${schoolCodeClean}|${st.login_id}|${academicSession}|${mode.key}|${fmtNum(totalObtained)}|${fmtNum(totalMax)}|${att.length}`);
      const isServerSigned = Boolean(serverSignatures[st.id]);

      const orderedScores = scores.slice().sort((a, b) => String(a.assessment.assessment_date || '').localeCompare(String(b.assessment.assessment_date || '')));
      const remarks = (data.remarks || []).filter(r => r.student_id === st.id).slice(0, 12);

      return {
        st, idx, att, presentCount, lateCount, excusedCount, absentCount, attendedCount,
        attendanceRate, punctualityRate, attStand, monthlyAtt,
        scores, orderedScores, examScores, testScores,
        totalObtained, totalMax, overallPct, overallGrade,
        examObt, examMax, examPct, testObt, testMax, testPct,
        subjectList, passedSubjects, failedSubjects, distinctionSubjects, cgpa,
        rankInfo, consistencyLabel, consistencyCls, completionRate, totalClassAssessments,
        resultStatus, resultCls, passed, rollVal, refToken, verHash, isServerSigned, remarks
      };
    });
  }

  function exportBroadsheetCsv(data, opts = {}) {
    const compiled = compileStudentRecords(data, opts);
    if (!compiled.length) return;
    const allSubjects = [...new Set(compiled.flatMap(r => r.subjectList.map(s => s.subject)))].sort((a, b) => a.localeCompare(b));
    const headers = [
      'Roll No', 'Student Name', 'Student ID',
      ...allSubjects.map(s => `${s} (%)`),
      'Total Obtained', 'Total Max', 'Overall (%)', 'Grade', 'CGPA',
      'Attendance (%)', 'Class Rank', 'Result Status', 'Verification Code'
    ];
    const rows = compiled.map(r => {
      const sMap = new Map(r.subjectList.map(s => [s.subject, fmtPct(s.pct)]));
      return [
        r.rollVal,
        r.st.full_name,
        r.st.login_id,
        ...allSubjects.map(s => sMap.get(s) || '—'),
        fmtNum(r.totalObtained),
        fmtNum(r.totalMax),
        r.overallPct !== null ? fmtPct(r.overallPct) : '—',
        r.overallGrade.grade,
        r.cgpa || '—',
        r.attendanceRate !== null ? fmtPct(r.attendanceRate) : '—',
        r.rankInfo ? `${r.rankInfo.rank}/${r.rankInfo.of}` : '—',
        r.resultStatus,
        r.verHash
      ];
    });
    const clsSlug = String(data.classInfo?.name || 'class').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const filename = `arixschool-result-broadsheet-${clsSlug}.csv`;
    if (window.Arix?.downloadCsv) {
      Arix.downloadCsv(filename, [headers, ...rows]);
    }
  }

  function buildOfficialReportHtml(data, opts = {}) {
    const school = data.school || opts.school || { name: 'ArixSchool', school_code: '' };
    const classInfo = data.classInfo || {};
    const clsName = classLabel(classInfo);
    const benchmarks = data.benchmarks || {};
    const compiled = compileStudentRecords(data, opts);

    const mode = modeMeta(opts.assessmentType || data.filters?.assessmentType || 'both');
    const reportTitle = (opts.reportTitle || '').trim() || mode.defaultTitle;
    const academicSession = (opts.academicSession || '').trim() || defaultAcademicSession();
    const affiliationLine = (opts.affiliationLine || '').trim();
    const schoolAddress = (opts.schoolAddress || '').trim();
    const promotionStatus = (opts.promotionStatus || '').trim();
    const reopenDate = (opts.reopenDate || '').trim();
    const generalNote = (opts.generalNote || '').trim();
    const showBenchmarks = opts.showBenchmarks !== false;
    const showChart = opts.showChart !== false;
    const showRank = Boolean(opts.showRank);
    const showInsights = opts.showInsights !== false;
    const showCoScholastic = opts.showCoScholastic !== false;
    const showDetails = opts.showDetails !== false;
    const showAttendanceRemarks = opts.showAttendanceRemarks !== false;
    const showGradingScale = opts.showGradingScale !== false;
    const showParentSlip = Boolean(opts.showParentSlip);

    const fromDate = opts.from || data.filters?.from || null;
    const toDate = opts.to || data.filters?.to || null;
    const periodLabel = fromDate || toDate
      ? `${fromDate ? fmtDate(fromDate) : 'Start'} to ${toDate ? fmtDate(toDate) : 'Present'}`
      : 'Full Recorded Term';

    const issueDateStr = new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' });
    const issueTimestamp = new Date().toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
    const teacherNames = (classInfo.teachers || []).map(t => t.full_name).filter(Boolean);
    const classTeacher = teacherNames.length ? teacherNames.join(', ') : 'Class Teacher';
    const schoolInitial = String(school.name || 'A').trim().slice(0, 1).toUpperCase() || 'A';
    const schoolUpper = String(school.name || 'ARIXSCHOOL').toUpperCase();
    const sealArcName = schoolUpper.slice(0, 26);

    let batchPassed = 0;
    let batchEvaluated = 0;

    const cards = compiled.map(rec => {
      const {
        st, idx, att, presentCount, lateCount, excusedCount, absentCount, attendedCount,
        attendanceRate, punctualityRate, attStand, monthlyAtt,
        orderedScores, examScores, testScores,
        totalObtained, totalMax, overallPct, overallGrade,
        examObt, examMax, examPct, testObt, testMax, testPct,
        subjectList, passedSubjects, failedSubjects, distinctionSubjects, cgpa,
        rankInfo, consistencyLabel, consistencyCls, completionRate, totalClassAssessments,
        resultStatus, resultCls, passed, rollVal, refToken, verHash, isServerSigned, remarks
      } = rec;

      if (overallPct !== null) {
        batchEvaluated += 1;
        if (passed) batchPassed += 1;
      }

      const sortedByPct = subjectList.slice().sort((a, b) => b.pct - a.pct);
      const topSubject = sortedByPct[0] || null;
      const lowestSubject = sortedByPct.length > 1 ? sortedByPct[sortedByPct.length - 1] : null;
      const belowTargetSubjects = subjectList.filter(s => s.pct < 60);

      let trendText = 'Insufficient history';
      let trendCls = 'neutral';
      if (orderedScores.length >= 2) {
        const mid = Math.floor(orderedScores.length / 2);
        const avgOf = arr => {
          const pcts = arr.map(sc => (Number(sc.obtained_marks) / Number(sc.assessment.total_marks)) * 100);
          return pcts.reduce((a, b) => a + b, 0) / pcts.length;
        };
        const firstAvg = avgOf(orderedScores.slice(0, mid));
        const secondAvg = avgOf(orderedScores.slice(mid));
        const diff = Math.round((secondAvg - firstAvg) * 10) / 10;
        if (diff >= 3) { trendText = `Improving (${fmtDelta(diff)})`; trendCls = 'excellent'; }
        else if (diff <= -3) { trendText = `Needs Focus (${fmtDelta(diff)})`; trendCls = 'support'; }
        else { trendText = `Consistent (${fmtDelta(diff)})`; trendCls = 'good'; }
      } else if (orderedScores.length === 1) {
        trendText = 'Single assessment recorded';
      }

      const singlePcts = orderedScores.map(sc => ({
        name: sc.assessment.name || 'Assessment',
        subj: sc.assessment.subject || 'Subject',
        pct: Math.round((Number(sc.obtained_marks) / Number(sc.assessment.total_marks)) * 1000) / 10
      }));
      const bestSingle = singlePcts.length ? singlePcts.reduce((a, b) => (b.pct > a.pct ? b : a), singlePcts[0]) : null;

      const subjectRowsHtml = subjectList.map((v, i) => {
        const deltaHtml = v.delta !== null
          ? `<span class="delta-tag ${v.delta >= 0 ? 'pos' : 'neg'}">${fmtDelta(v.delta)}</span>`
          : '<span class="muted">—</span>';
        const splitCell = mode.key === 'both'
          ? `<td class="num muted">${v.examMax > 0 ? fmtPct((v.examObt / v.examMax) * 100) : '—'}</td><td class="num muted">${v.testMax > 0 ? fmtPct((v.testObt / v.testMax) * 100) : '—'}</td>`
          : '';
        return `<tr>
          <td class="num">${i + 1}</td>
          <td class="subj-name"><strong>${esc(v.subject)}</strong><small class="subj-cnt">${v.count} eval${v.count === 1 ? '' : 's'}</small></td>
          ${splitCell}
          <td class="num"><strong>${fmtNum(v.obtained)}</strong></td>
          <td class="num">${fmtNum(v.total)}</td>
          <td class="pct-cell">
            <div class="pct-line"><span>${fmtPct(v.pct)}</span><div class="mini-bar"><i class="bar-${v.gm.cls}" style="width:${Math.max(0, Math.min(100, v.pct))}%"></i></div></div>
          </td>
          <td class="center"><span class="grade-pill ${v.gm.cls}">${v.gm.grade}</span></td>
          <td class="num">${v.gm.gpStr}</td>
          ${showBenchmarks ? `<td class="num muted">${v.stat ? fmtPct(v.stat.avg) : '—'}</td><td class="num muted">${v.stat ? fmtPct(v.stat.highest) : '—'}</td><td class="num">${deltaHtml}</td>` : ''}
          <td>${esc(v.gm.descriptor)}</td>
        </tr>`;
      }).join('');

      const subjectColSpan = 8 + (mode.key === 'both' ? 2 : 0) + (showBenchmarks ? 3 : 0);
      const overallDelta = (overallPct !== null && benchmarks.classAverage != null)
        ? Math.round((overallPct - benchmarks.classAverage) * 10) / 10
        : null;

      const totalRowHtml = subjectList.length ? `
        <tr class="total-row">
          <td colspan="2"><strong>GRAND TOTAL / CUMULATIVE</strong></td>
          ${mode.key === 'both' ? `<td class="num"><strong>${examPct !== null ? fmtPct(examPct) : '—'}</strong></td><td class="num"><strong>${testPct !== null ? fmtPct(testPct) : '—'}</strong></td>` : ''}
          <td class="num"><strong>${fmtNum(totalObtained)}</strong></td>
          <td class="num"><strong>${fmtNum(totalMax)}</strong></td>
          <td class="num"><strong>${fmtPct(overallPct)}</strong></td>
          <td class="center"><span class="grade-pill ${overallGrade.cls}">${overallGrade.grade}</span></td>
          <td class="num"><strong>${cgpa || overallGrade.gpStr}</strong></td>
          ${showBenchmarks ? `<td class="num">${benchmarks.classAverage != null ? fmtPct(benchmarks.classAverage) : '—'}</td><td class="num">${benchmarks.classHighest != null ? fmtPct(benchmarks.classHighest) : '—'}</td><td class="num">${overallDelta !== null ? `<span class="delta-tag ${overallDelta >= 0 ? 'pos' : 'neg'}">${fmtDelta(overallDelta)}</span>` : '—'}</td>` : ''}
          <td><strong>${esc(overallGrade.descriptor)}</strong></td>
        </tr>` : '';

      const splitStripHtml = mode.key === 'both' && (examScores.length > 0 || testScores.length > 0) ? `
        <div class="split-strip">
          <div class="split-box">
            <span class="split-label">FORMAL EXAMINATIONS</span>
            <div class="split-val"><strong>${examPct !== null ? fmtPct(examPct) : '—'}</strong><span>${examScores.length} exam${examScores.length === 1 ? '' : 's'} · ${fmtNum(examObt)} / ${fmtNum(examMax)} marks</span></div>
          </div>
          <div class="split-box">
            <span class="split-label">CONTINUOUS TESTS &amp; QUIZZES</span>
            <div class="split-val"><strong>${testPct !== null ? fmtPct(testPct) : '—'}</strong><span>${testScores.length} test${testScores.length === 1 ? '' : 's'} · ${fmtNum(testObt)} / ${fmtNum(testMax)} marks</span></div>
          </div>
        </div>` : '';

      const chartHtml = showChart && subjectList.length > 0 ? `
        <section class="rc-section avoid-break">
          <div class="rc-sec-head">
            <h3>Subject Performance Profile</h3>
            <span>Visual comparison${showBenchmarks ? ' against class average' : ''}</span>
          </div>
          ${buildSubjectChartSvg(subjectList, showBenchmarks)}
        </section>` : '';

      const insightsHtml = showInsights && subjectList.length > 0 ? `
        <section class="rc-section avoid-break">
          <div class="rc-sec-head">
            <h3>Academic Profile &amp; Diagnostic Insights</h3>
            <span>Computed directly from verified marks</span>
          </div>
          <div class="insights-grid">
            <div class="insight-card">
              <span class="insight-lbl">STRONGEST SUBJECT</span>
              <strong>${topSubject ? `${esc(topSubject.subject)} · ${fmtPct(topSubject.pct)} (${topSubject.gm.grade})` : '—'}</strong>
              <small>${bestSingle ? `Peak assessment: ${esc(bestSingle.name)} (${fmtPct(bestSingle.pct)})` : 'Highest subject mastery'}</small>
            </div>
            <div class="insight-card">
              <span class="insight-lbl">PRIMARY FOCUS AREA</span>
              <strong>${lowestSubject ? `${esc(lowestSubject.subject)} · ${fmtPct(lowestSubject.pct)} (${lowestSubject.gm.grade})` : (topSubject && topSubject.pct < 60 ? `${esc(topSubject.subject)} · ${fmtPct(topSubject.pct)}` : 'Balanced across subjects')}</strong>
              <small>${belowTargetSubjects.length ? `${belowTargetSubjects.length} subject${belowTargetSubjects.length === 1 ? '' : 's'} below 60% target` : 'All evaluated subjects ≥ 60%'}</small>
            </div>
            <div class="insight-card">
              <span class="insight-lbl">SCORE TRAJECTORY</span>
              <strong class="trend-val ${trendCls}">${esc(trendText)}</strong>
              <small>${orderedScores.length} chronological evaluation${orderedScores.length === 1 ? '' : 's'}</small>
            </div>
            <div class="insight-card">
              <span class="insight-lbl">CLASS CONTEXT</span>
              <strong>${benchmarks.classMedian != null ? `Class Median ${fmtPct(benchmarks.classMedian)}` : `${passedSubjects}/${subjectList.length} Subjects Cleared`}</strong>
              <small>${benchmarks.classAverage != null ? `Avg ${fmtPct(benchmarks.classAverage)} · High ${fmtPct(benchmarks.classHighest)}` : 'Verified class statistics'}</small>
            </div>
          </div>
        </section>` : '';

      const coScholasticHtml = showCoScholastic ? `
        <section class="rc-section avoid-break">
          <div class="rc-sec-head">
            <h3>Co-Scholastic Indicators &amp; Learning Habits</h3>
            <span>Verified attendance/assessment indicators &amp; conduct endorsement</span>
          </div>
          <div class="co-grid">
            <div class="co-card">
              <span>Attendance Consistency</span>
              <strong class="status-inline ${attStand.cls}">${esc(attStand.label)}</strong>
              <small>${attendanceRate !== null ? `${fmtPct(attendanceRate)} recorded` : 'No logs yet'}</small>
            </div>
            <div class="co-card">
              <span>Punctuality Index</span>
              <strong>${punctualityRate !== null ? fmtPct(punctualityRate) : '—'}</strong>
              <small>${attendedCount ? `${presentCount} on-time · ${lateCount} late` : 'No arrival logs'}</small>
            </div>
            <div class="co-card">
              <span>Assessment Participation</span>
              <strong>${completionRate !== null ? `${completionRate}%` : '—'}</strong>
              <small>${totalClassAssessments ? `${orderedScores.length} of ${totalClassAssessments} class evals` : 'Pending evaluations'}</small>
            </div>
            <div class="co-card">
              <span>Subject Balance</span>
              <strong class="trend-val ${consistencyCls}">${esc(consistencyLabel)}</strong>
              <small>${distinctionSubjects ? `${distinctionSubjects} subject distinction${distinctionSubjects === 1 ? '' : 's'} (≥75%)` : `${passedSubjects} subject${passedSubjects === 1 ? '' : 's'} cleared`}</small>
            </div>
          </div>
          <div class="conduct-strip">
            <div><span>Conduct &amp; Discipline</span><i></i></div>
            <div><span>Class Participation</span><i></i></div>
            <div><span>Teamwork &amp; Leadership</span><i></i></div>
            <div><span>Work Neatness</span><i></i></div>
          </div>
        </section>` : '';

      const detailRowsHtml = orderedScores.map(sc => {
        const a = sc.assessment;
        const pct = Number(a.total_marks) > 0 ? Math.round((Number(sc.obtained_marks) / Number(a.total_marks)) * 1000) / 10 : 0;
        const gm = gradeMeta(pct);
        const typeStr = String(a.assessment_type || 'assessment').toLowerCase();
        return `<tr>
          <td class="nowrap">${fmtDate(a.assessment_date)}</td>
          <td><strong>${esc(a.name || 'Assessment')}</strong></td>
          <td>${esc(a.subject || 'Subject')}</td>
          <td class="center"><span class="type-pill ${typeStr === 'exam' ? 'exam' : 'test'}">${esc(typeStr.toUpperCase())}</span></td>
          <td class="num">${fmtNum(sc.obtained_marks)}</td>
          <td class="num">${fmtNum(a.total_marks)}</td>
          <td class="num"><strong>${fmtPct(pct)}</strong></td>
          <td class="center"><span class="grade-pill ${gm.cls}">${gm.grade}</span></td>
          <td class="muted">${esc(sc.score_remarks || '—')}</td>
        </tr>`;
      }).join('');

      const remarksHtml = remarks.length
        ? `<div class="remarks-grid">${remarks.map(r => `
            <div class="remark-card">
              <div class="remark-head">
                <span class="remark-cat">${esc(String(r.category || 'Overall').replace(/^./, c => c.toUpperCase()))}</span>
                <span class="remark-date">${fmtDate(r.created_at)}${r.assessment ? ` · ${esc(r.assessment.name)}` : ''}</span>
              </div>
              <p>${esc(r.note)}</p>
            </div>`).join('')}</div>`
        : '<p class="muted-note">No individual teacher remarks recorded for this reporting period.</p>';

      const monthlyAttHtml = monthlyAtt.length > 1
        ? `<div class="monthly-att">${monthlyAtt.map(m => {
            const mp = Math.round((m.attended / m.total) * 100);
            return `<span class="month-chip"><b>${esc(fmtMonthKey(m.ym))}</b> ${mp}% <i>(${m.attended}/${m.total})</i></span>`;
          }).join('')}</div>`
        : '';

      const declarationParts = [];
      if (promotionStatus) declarationParts.push(`<strong>Official Result / Promotion Status:</strong> ${esc(promotionStatus)}`);
      if (reopenDate) declarationParts.push(`<strong>Next Term Commences:</strong> ${fmtDate(reopenDate)}`);
      if (generalNote) declarationParts.push(`<strong>Institutional Note:</strong> ${esc(generalNote)}`);
      const declarationBoxHtml = declarationParts.length
        ? `<div class="principal-note">${declarationParts.join('<span class="note-sep"> · </span>')}</div>`
        : '';

      const standingKpi = showRank && rankInfo
        ? `<div class="kpi-box"><span class="kpi-label">CLASS STANDING</span><strong class="kpi-value">${ordinal(rankInfo.rank)} <span class="kpi-gp">/ ${rankInfo.of}</span></strong><small>${rankInfo.percentile}th percentile in class</small></div>`
        : `<div class="kpi-box"><span class="kpi-label">RESULT STANDING</span><strong class="kpi-value kpi-status ${resultCls}">${esc(resultStatus)}</strong><small>${showBenchmarks && benchmarks.classAverage != null ? `Class avg ${fmtPct(benchmarks.classAverage)} (${benchmarks.classSize || compiled.length} students)` : `${subjectList.length} subject${subjectList.length === 1 ? '' : 's'} evaluated`}</small></div>`;

      const addressRowHtml = st.profile?.address
        ? `<tr><th>Residential Address</th><td colspan="3">${esc(st.profile.address)}</td><th>Verification ID</th><td class="mono">${esc(verHash)}</td></tr>`
        : '';

      const parentSlipHtml = showParentSlip ? `
        <div class="rc-tear-slip avoid-break">
          <div class="tear-line"><span>✂ PARENT / GUARDIAN ACKNOWLEDGEMENT SLIP (DETACH &amp; RETURN TO CLASS TEACHER)</span></div>
          <div class="tear-body">
            <div>I acknowledge receipt of the <strong>${esc(reportTitle)}</strong> (${esc(academicSession)}) for <strong>${esc(st.full_name)}</strong> (ID: <span class="mono">${esc(st.login_id)}</span> · ${esc(clsName)} · Overall: <strong>${overallPct !== null ? fmtPct(overallPct) : '—'}</strong> · Ref: <span class="mono">${esc(verHash)}</span>).</div>
            <div class="tear-sigs">
              <span>Parent / Guardian Name: ___________________________</span>
              <span>Signature &amp; Date: _______________________</span>
            </div>
          </div>
        </div>` : '';

      const sealPathId = `seal-arc-${idx}`;

      return `<article class="rc-sheet page-break" id="rc-student-${idx}" data-student-id="${esc(st.id)}" data-student-name="${esc(st.full_name)}">
        <div class="rc-frame">
          <div class="rc-watermark" aria-hidden="true">${esc(schoolUpper)} · OFFICIAL TRANSCRIPT</div>
          <header class="rc-header">
            <div class="rc-crest" aria-hidden="true">
              <svg viewBox="0 0 64 64" width="58" height="58">
                <path d="M32 3 L57 11.5 V30 C57 46.5 44.5 56.5 32 61 C19.5 56.5 7 46.5 7 30 V11.5 Z" fill="#10203d" stroke="#b68a2e" stroke-width="2.6"/>
                <path d="M32 8.5 L51.5 15 V29.5 C51.5 42.5 41.5 51.5 32 55 C22.5 51.5 12.5 42.5 12.5 29.5 V15 Z" fill="none" stroke="#e2c278" stroke-width="1"/>
                <text x="32" y="40" text-anchor="middle" fill="#ffffff" font-family="Georgia,serif" font-weight="700" font-size="25">${esc(schoolInitial)}</text>
              </svg>
            </div>
            <div class="rc-school-meta">
              <div class="rc-kicker">OFFICIAL INSTITUTIONAL ACADEMIC TRANSCRIPT ${school.school_code ? `· CODE ${esc(school.school_code)}` : ''}</div>
              <h1 class="rc-school-name">${esc(school.name || 'ArixSchool')}</h1>
              ${affiliationLine ? `<div class="rc-subline">${esc(affiliationLine)}</div>` : ''}
              ${schoolAddress ? `<div class="rc-addrline">${esc(schoolAddress)}</div>` : ''}
              <div class="rc-doc-title">${esc(reportTitle)}</div>
              <div class="rc-meta-line">
                <span>Academic Session: <strong>${esc(academicSession)}</strong></span>
                <span>Evaluation Period: <strong>${esc(periodLabel)}</strong></span>
                <span class="scope-badge">${esc(mode.badge)}</span>
              </div>
            </div>
            <div class="rc-doc-ref">
              <div class="rc-ref-stack">
                <div><span>Document Ref</span><strong>${esc(refToken)}</strong></div>
                <div><span>Date of Issue</span><strong>${esc(issueDateStr)}</strong></div>
                <div><span>${isServerSigned ? 'Signed Checksum' : 'Verification'}</span><strong>${esc(verHash)}</strong></div>
              </div>
              ${buildVerificationMatrixSvg(verHash)}
            </div>
          </header>

          <section class="rc-section">
            <table class="rc-profile-table">
              <tbody>
                <tr>
                  <th>Student Name</th><td class="strong-val">${esc(st.full_name)}</td>
                  <th>Student ID</th><td class="mono">${esc(st.login_id)}</td>
                  <th>Roll Number</th><td>${esc(rollVal)}</td>
                </tr>
                <tr>
                  <th>Class &amp; Section</th><td>${esc(clsName)}</td>
                  <th>Date of Birth</th><td>${fmtDate(st.profile?.date_of_birth)}</td>
                  <th>House</th><td>${esc(st.profile?.house || '—')}</td>
                </tr>
                <tr>
                  <th>Class Teacher</th><td>${esc(classTeacher)}</td>
                  <th>Guardian Contact</th><td>${esc(st.profile?.mobile || '—')}</td>
                  <th>Result Standing</th><td><span class="status-inline ${resultCls}">${esc(resultStatus)}</span></td>
                </tr>
                ${addressRowHtml}
              </tbody>
            </table>
          </section>

          <section class="rc-kpis">
            <div class="kpi-box">
              <span class="kpi-label">OVERALL PERCENTAGE</span>
              <strong class="kpi-value">${overallPct !== null ? fmtPct(overallPct) : '—'}</strong>
              <small>${totalMax > 0 ? `${fmtNum(totalObtained)} / ${fmtNum(totalMax)} marks` : 'No marks recorded'}</small>
            </div>
            <div class="kpi-box">
              <span class="kpi-label">GRADE &amp; CGPA</span>
              <strong class="kpi-value">${overallGrade.grade} <span class="kpi-gp">${cgpa ? `· CGPA ${cgpa}` : (overallGrade.gpStr !== '—' ? `· GP ${overallGrade.gpStr}` : '')}</span></strong>
              <small>${esc(overallGrade.descriptor)}</small>
            </div>
            <div class="kpi-box">
              <span class="kpi-label">ATTENDANCE RATE</span>
              <strong class="kpi-value">${attendanceRate !== null ? fmtPct(attendanceRate) : '—'}</strong>
              <small>${att.length ? `${attendedCount} of ${att.length} days · ${attStand.label}` : 'No attendance logged'}</small>
            </div>
            <div class="kpi-box">
              <span class="kpi-label">SUBJECT CLEARANCE</span>
              <strong class="kpi-value">${subjectList.length ? `${passedSubjects}/${subjectList.length}` : '—'}</strong>
              <small>${distinctionSubjects ? `${distinctionSubjects} distinction${distinctionSubjects === 1 ? '' : 's'} (≥75%)` : (failedSubjects === 0 && subjectList.length ? 'All subjects passed' : `${failedSubjects} need${failedSubjects === 1 ? 's' : ''} support`)}</small>
            </div>
            ${standingKpi}
          </section>

          ${splitStripHtml}

          <section class="rc-section">
            <div class="rc-sec-head">
              <h3>Section I · Scholastic Performance (Subject-Wise Statement of Marks)</h3>
              <span>${esc(mode.scopeText)}</span>
            </div>
            <table class="rc-table">
              <thead>
                <tr>
                  <th class="num" style="width:24px">#</th>
                  <th>Subject</th>
                  ${mode.key === 'both' ? '<th class="num" style="width:50px">Exams</th><th class="num" style="width:50px">Tests</th>' : ''}
                  <th class="num" style="width:56px">Obtained</th>
                  <th class="num" style="width:50px">Max</th>
                  <th style="width:104px">Percentage</th>
                  <th class="center" style="width:44px">Grade</th>
                  <th class="num" style="width:34px">GP</th>
                  ${showBenchmarks ? '<th class="num" style="width:52px">Cls Avg</th><th class="num" style="width:50px">High</th><th class="num" style="width:52px">vs Avg</th>' : ''}
                  <th style="width:88px">Standing</th>
                </tr>
              </thead>
              <tbody>
                ${subjectRowsHtml || `<tr><td colspan="${subjectColSpan}" class="empty-row">No ${mode.key === 'exam' ? 'examination' : mode.key === 'test' ? 'test' : 'assessment'} marks recorded for this student in the selected period.</td></tr>`}
                ${totalRowHtml}
              </tbody>
            </table>
          </section>

          ${chartHtml}
          ${insightsHtml}
          ${coScholasticHtml}

          ${showDetails ? `
          <section class="rc-section">
            <div class="rc-sec-head">
              <h3>Section II · Detailed ${mode.key === 'exam' ? 'Examination' : mode.key === 'test' ? 'Test' : 'Examination & Test'} Register</h3>
              <span>${orderedScores.length} verified record${orderedScores.length === 1 ? '' : 's'}</span>
            </div>
            <table class="rc-table compact">
              <thead>
                <tr>
                  <th style="width:78px">Date</th>
                  <th>Assessment</th>
                  <th>Subject</th>
                  <th class="center" style="width:52px">Type</th>
                  <th class="num" style="width:54px">Obtained</th>
                  <th class="num" style="width:48px">Max</th>
                  <th class="num" style="width:54px">Percent</th>
                  <th class="center" style="width:44px">Grade</th>
                  <th>Remarks</th>
                </tr>
              </thead>
              <tbody>
                ${detailRowsHtml || `<tr><td colspan="9" class="empty-row">No detailed assessment records found for the selected filter.</td></tr>`}
              </tbody>
            </table>
          </section>` : ''}

          ${showAttendanceRemarks ? `
          <section class="rc-section avoid-break">
            <div class="rc-sec-head">
              <h3>Section III · Attendance &amp; Punctuality Record</h3>
              <span>Recorded school days in reporting period</span>
            </div>
            <div class="att-matrix">
              <div><span>Recorded Days</span><strong>${att.length}</strong></div>
              <div><span>Present</span><strong class="c-green">${presentCount}</strong></div>
              <div><span>Late</span><strong class="c-amber">${lateCount}</strong></div>
              <div><span>Excused</span><strong>${excusedCount}</strong></div>
              <div><span>Absent</span><strong class="c-red">${absentCount}</strong></div>
              <div><span>Standing</span><strong class="status-inline ${attStand.cls}">${attStand.label}</strong></div>
            </div>
            ${attendanceRate !== null ? `<div class="att-bar-wrap"><div class="att-bar"><i class="bar-${attStand.cls}" style="width:${Math.max(0, Math.min(100, attendanceRate))}%"></i></div><span>${fmtPct(attendanceRate)} attendance (${attendedCount}/${att.length})</span></div>` : ''}
            ${monthlyAttHtml}
          </section>

          <section class="rc-section avoid-break">
            <div class="rc-sec-head">
              <h3>Section IV · Faculty Remarks &amp; Official Observations</h3>
              <span>Qualitative academic &amp; behavioural review</span>
            </div>
            ${remarksHtml}
            ${declarationBoxHtml}
          </section>` : (declarationBoxHtml ? `<section class="rc-section avoid-break">${declarationBoxHtml}</section>` : '')}

          ${showGradingScale ? `
          <section class="rc-grading avoid-break">
            <div class="rc-grading-title">OFFICIAL 8-POINT SCHOLASTIC GRADING SCALE, CGPA FORMULA &amp; PASSING CRITERIA</div>
            <div class="rc-grading-grid">
              <span><b>A1</b> 91–100% (10.0 · Outstanding)</span>
              <span><b>A2</b> 81–90% (9.0 · Excellent)</span>
              <span><b>B1</b> 71–80% (8.0 · Very Good)</span>
              <span><b>B2</b> 61–70% (7.0 · Good)</span>
              <span><b>C1</b> 51–60% (6.0 · Above Avg)</span>
              <span><b>C2</b> 41–50% (5.0 · Average)</span>
              <span><b>D</b> 33–40% (4.0 · Pass)</span>
              <span><b>E</b> &lt;33% (0.0 · Support)</span>
            </div>
            <div class="rc-policy-line">CGPA = Sum of Subject Grade Points ÷ Evaluated Subjects · Minimum passing threshold: 33% per subject · Recommended attendance: ≥75%.</div>
          </section>` : ''}

          <footer class="rc-footer avoid-break">
            <div class="rc-signatures">
              <div class="sig-col">
                <div class="sig-line"></div>
                <strong>${esc(classTeacher)}</strong>
                <span>Class Teacher</span>
              </div>
              <div class="sig-col">
                <div class="sig-line"></div>
                <strong>Parent / Guardian</strong>
                <span>Signature &amp; Date</span>
              </div>
              <div class="sig-col sig-seal-col">
                <div class="seal-svg-wrap" aria-label="Official School Seal">
                  <svg viewBox="0 0 110 110" width="72" height="72">
                    <defs>
                      <path id="${sealPathId}" d="M 55, 55 m -36, 0 a 36,36 0 1,1 72,0 a 36,36 0 1,1 -72,0"/>
                    </defs>
                    <circle cx="55" cy="55" r="50" fill="none" stroke="#b68a2e" stroke-width="2" stroke-dasharray="3 2"/>
                    <circle cx="55" cy="55" r="44" fill="none" stroke="#10203d" stroke-width="1.4"/>
                    <circle cx="55" cy="55" r="28" fill="none" stroke="#b68a2e" stroke-width="1"/>
                    <text fill="#10203d" font-family="Georgia,serif" font-weight="700" font-size="6.4" letter-spacing="1.2">
                      <textPath href="#${sealPathId}" startOffset="50%" text-anchor="middle">${esc(sealArcName)} · OFFICIAL SEAL</textPath>
                    </text>
                    <text x="55" y="54" text-anchor="middle" fill="#b68a2e" font-family="Georgia,serif" font-weight="700" font-size="16">${esc(schoolInitial)}</text>
                    <text x="55" y="66" text-anchor="middle" fill="#10203d" font-family="Georgia,serif" font-weight="700" font-size="6.5" letter-spacing="0.8">VERIFIED</text>
                  </svg>
                </div>
              </div>
              <div class="sig-col">
                <div class="sig-line"></div>
                <strong>Principal / Head of School</strong>
                <span>Authorised Signatory</span>
              </div>
            </div>
            <div class="rc-cert-line">
              Certified that the above particulars and scholastic marks are compiled from verified official records of ${esc(school.name || 'ArixSchool')}. Unrecorded assessments are excluded and never treated as zero.
            </div>
            <div class="rc-auth-bar">
              <span>Document Ref: ${esc(refToken)} · ${isServerSigned ? 'Signed' : 'Checksum'}: ${esc(verHash)}</span>
              <span>Issued ${esc(issueTimestamp)} · Official ArixSchool Transcript</span>
            </div>
            ${parentSlipHtml}
          </footer>
        </div>
      </article>`;
    }).join('');

    const jumpSelectHtml = compiled.length > 1
      ? `<select id="rc-jump-select" class="rc-jump-select" aria-label="Jump to student report card">${compiled.map((r, i) => `<option value="rc-student-${i}">${i + 1}. ${esc(r.st.full_name)}${r.st.profile?.roll_no ? ` (Roll ${esc(r.st.profile.roll_no)})` : ''}</option>`).join('')}</select>
         <label class="rc-focus-toggle"><input type="checkbox" id="rc-single-only"><span>Single student only</span></label>`
      : '';

    const batchSummary = batchEvaluated > 0
      ? ` · ${batchPassed}/${batchEvaluated} passed${benchmarks.classAverage != null ? ` · Class avg ${fmtPct(benchmarks.classAverage)}` : ''}`
      : '';

    const broadsheetBtnHtml = compiled.length > 1
      ? `<button type="button" class="rc-btn-secondary" id="rc-export-broadsheet">Export Broadsheet CSV</button>`
      : '';

    const toolbarHtml = `
      <div class="rc-toolbar no-print">
        <div class="rc-toolbar-left">
          <strong>${esc(school.name || 'ArixSchool')} · ${esc(reportTitle)}</strong>
          <span>${compiled.length} official report card${compiled.length === 1 ? '' : 's'} · ${esc(clsName)} · ${esc(mode.badge)}${esc(batchSummary)}</span>
        </div>
        <div class="rc-toolbar-actions">
          ${jumpSelectHtml}
          ${broadsheetBtnHtml}
          <button type="button" class="rc-btn-secondary" id="rc-save-html">Save HTML</button>
          <button type="button" class="rc-btn-primary" id="rc-print-btn">Print / Save as PDF</button>
          <button type="button" class="rc-btn-secondary" id="rc-close-btn">Close</button>
        </div>
      </div>`;

    return `${toolbarHtml}<main class="rc-container">${cards}</main>`;
  }

  const REPORT_CSS = `
    *{box-sizing:border-box}
    body{margin:0;padding:0;background:#e6ecf5;color:#10203d;font:12px/1.42 "DM Sans",Inter,system-ui,-apple-system,"Segoe UI",Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    .rc-toolbar{position:sticky;top:0;z-index:100;display:flex;align-items:center;justify-content:space-between;gap:14px;padding:12px 24px;background:#10203d;color:#fff;box-shadow:0 6px 20px rgba(15,23,42,.25)}
    .rc-toolbar-left strong{display:block;font-size:14px;letter-spacing:-.01em}
    .rc-toolbar-left span{display:block;font-size:11.5px;color:#b8c7e4;margin-top:2px}
    .rc-toolbar-actions{display:flex;gap:8px;align-items:center;flex-shrink:0;flex-wrap:wrap}
    .rc-jump-select{border:1px solid rgba(255,255,255,.28);border-radius:9px;padding:8px 10px;background:#1c3159;color:#fff;font-size:12px;font-weight:600;max-width:210px}
    .rc-focus-toggle{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:#dbe7ff;cursor:pointer;padding:0 4px}
    .rc-focus-toggle input{accent-color:#60a5fa}
    .rc-btn-primary{border:0;border-radius:9px;padding:9px 16px;background:#315cf5;color:#fff;font-weight:700;font-size:12.5px;cursor:pointer}
    .rc-btn-primary:hover{background:#2146db}
    .rc-btn-secondary{border:1px solid rgba(255,255,255,.28);border-radius:9px;padding:9px 13px;background:transparent;color:#fff;font-weight:600;font-size:12px;cursor:pointer}
    .rc-btn-secondary:hover{background:rgba(255,255,255,.1)}
    .rc-container{padding:24px 16px 48px}
    .rc-sheet{max-width:210mm;margin:0 auto 26px;background:#fff;padding:8.5mm;box-shadow:0 16px 42px rgba(15,23,42,.14);border-radius:4px}
    .rc-sheet.rc-hidden{display:none!important}
    .rc-frame{border:2.2px solid #10203d;padding:12px 14px 10px;position:relative;overflow:hidden}
    .rc-frame::before{content:"";position:absolute;inset:3.5px;border:0.9px solid #c5a358;pointer-events:none}
    .rc-watermark{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%) rotate(-30deg);font-family:Georgia,"Times New Roman",serif;font-size:31px;font-weight:700;letter-spacing:.14em;color:#10203d;opacity:.035;white-space:nowrap;pointer-events:none;user-select:none;z-index:0}
    .rc-frame > *:not(.rc-watermark){position:relative;z-index:1}
    .rc-header{display:flex;align-items:center;gap:12px;padding-bottom:9px;border-bottom:2px solid #10203d;margin-bottom:9px}
    .rc-crest{flex:0 0 auto}
    .rc-school-meta{flex:1;min-width:0}
    .rc-kicker{font-size:8.2px;font-weight:800;letter-spacing:.14em;color:#a67c22;text-transform:uppercase}
    .rc-school-name{font-family:Georgia,"Times New Roman",serif;font-size:20px;font-weight:700;color:#10203d;margin:2px 0 1px;line-height:1.15}
    .rc-subline{font-size:9.8px;font-weight:700;color:#334155;letter-spacing:.02em}
    .rc-addrline{font-size:9.2px;color:#64748b;margin-top:1px}
    .rc-doc-title{font-size:12px;font-weight:800;color:#1e42b8;letter-spacing:.02em;margin-top:3px;text-transform:uppercase}
    .rc-meta-line{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:4px;font-size:9.5px;color:#475569}
    .scope-badge{display:inline-block;padding:2px 8px;border-radius:999px;background:#edf2ff;border:1px solid #c6d4ff;color:#1e3fa8;font-size:8px;font-weight:800;letter-spacing:.06em}
    .rc-doc-ref{flex:0 0 auto;display:flex;align-items:center;gap:9px;border-left:1px solid #dbe3ef;padding-left:10px}
    .rc-ref-stack{text-align:right;font-size:9px;color:#475569}
    .rc-ref-stack div{margin-bottom:3.5px}
    .rc-ref-stack div:last-child{margin-bottom:0}
    .rc-ref-stack span{display:block;font-size:7.5px;text-transform:uppercase;letter-spacing:.08em;color:#64748b}
    .rc-ref-stack strong{font-family:ui-monospace,Consolas,monospace;font-size:9.2px;color:#10203d}
    .ver-matrix{display:block;flex:0 0 auto}
    .rc-section{margin-bottom:9px}
    .rc-profile-table{width:100%;border-collapse:collapse;font-size:10px}
    .rc-profile-table th,.rc-profile-table td{border:1px solid #d2dceb;padding:4px 6.5px;text-align:left}
    .rc-profile-table th{background:#f2f5fb;color:#334155;font-size:8.5px;text-transform:uppercase;letter-spacing:.05em;font-weight:700;width:13%}
    .rc-profile-table td{width:20.3%;color:#10203d}
    .strong-val{font-weight:800;font-size:11px}
    .mono{font-family:ui-monospace,Consolas,monospace;font-weight:700;font-size:9.5px}
    .rc-kpis{display:grid;grid-template-columns:repeat(5,1fr);gap:6px;margin-bottom:9px}
    .kpi-box{border:1px solid #d2dceb;border-top:3px solid #10203d;border-radius:4px;padding:6px 7px;background:#fafcff}
    .kpi-label{display:block;font-size:7.5px;font-weight:800;letter-spacing:.08em;color:#64748b}
    .kpi-value{display:block;font-size:14.5px;font-weight:800;color:#10203d;margin:2px 0;line-height:1.15}
    .kpi-gp{font-size:9.5px;font-weight:700;color:#1e42b8}
    .kpi-status{font-size:10px;letter-spacing:.02em;padding:2px 0}
    .kpi-box small{display:block;font-size:8.3px;color:#64748b;line-height:1.25}
    .split-strip{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:9px}
    .split-box{border:1px solid #d2dceb;border-left:3px solid #b68a2e;border-radius:4px;padding:5px 9px;background:#fcfdff;display:flex;flex-direction:column;gap:1px}
    .split-label{font-size:7.8px;font-weight:800;letter-spacing:.08em;color:#1e42b8}
    .split-val{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
    .split-val strong{font-size:13px;color:#10203d}
    .split-val span{font-size:9.2px;color:#475569}
    .rc-sec-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:4.5px;border-bottom:1.5px solid #d2dceb;padding-bottom:2.5px}
    .rc-sec-head h3{font-size:10px;font-weight:800;color:#10203d;margin:0;text-transform:uppercase;letter-spacing:.05em}
    .rc-sec-head span{font-size:8.5px;color:#64748b}
    .rc-table{width:100%;border-collapse:collapse;font-size:9.6px}
    .rc-table th,.rc-table td{border:1px solid #d2dceb;padding:4px 5.5px;text-align:left;vertical-align:middle}
    .rc-table thead th{background:#10203d;color:#fff;font-size:8px;text-transform:uppercase;letter-spacing:.05em;font-weight:700}
    .rc-table tbody tr:nth-child(even){background:#f8fafd}
    .rc-table.compact th,.rc-table.compact td{padding:3.2px 5px;font-size:9px}
    .rc-table .total-row td{background:#ecf2fc!important;border-top:2px solid #10203d;font-size:10px}
    .rc-table .num{text-align:right;font-variant-numeric:tabular-nums}
    .rc-table .center{text-align:center}
    .rc-table .nowrap{white-space:nowrap}
    .rc-table .muted{color:#475569}
    .subj-cnt{display:block;font-size:8px;color:#64748b;font-weight:500}
    .empty-row{text-align:center;color:#64748b;padding:10px!important;font-style:italic}
    .pct-line{display:flex;align-items:center;gap:4px}
    .pct-line span{min-width:31px;text-align:right;font-weight:700;font-variant-numeric:tabular-nums}
    .mini-bar{flex:1;height:5px;background:#e4eaf5;border-radius:999px;overflow:hidden;min-width:34px}
    .mini-bar i{display:block;height:100%;border-radius:999px}
    .bar-excellent{background:#15803d}
    .bar-good{background:#2347b8}
    .bar-average,.bar-pass{background:#b45309}
    .bar-support{background:#b91c1c}
    .bar-neutral{background:#64748b}
    .delta-tag{font-size:8.8px;font-weight:700;font-variant-numeric:tabular-nums}
    .delta-tag.pos{color:#116b45}
    .delta-tag.neg{color:#a82c3a}
    .grade-pill{display:inline-block;padding:1.5px 5px;border-radius:4px;font-size:8.8px;font-weight:800}
    .grade-pill.excellent,.status-inline.excellent{background:#e3f7ec;color:#116b45}
    .grade-pill.good,.status-inline.good{background:#eaf1ff;color:#1e42b8}
    .grade-pill.average,.grade-pill.pass,.status-inline.average{background:#fff4db;color:#8c5d11}
    .grade-pill.support,.status-inline.support{background:#fdecee;color:#a82c3a}
    .grade-pill.neutral,.status-inline.neutral{background:#f1f5f9;color:#475569}
    .status-inline{display:inline-block;padding:1px 6px;border-radius:4px;font-size:8.8px;font-weight:800}
    .kpi-status.excellent{color:#116b45;background:none;padding:0}
    .kpi-status.good{color:#1e42b8;background:none;padding:0}
    .kpi-status.support{color:#a82c3a;background:none;padding:0}
    .kpi-status.neutral{color:#475569;background:none;padding:0}
    .type-pill{display:inline-block;padding:1px 5px;border-radius:999px;font-size:7.8px;font-weight:800;letter-spacing:.05em}
    .type-pill.exam{background:#10203d;color:#fff}
    .type-pill.test{background:#e8eefc;color:#1e42b8}
    .rc-chart-box{border:1px solid #d2dceb;border-radius:4px;padding:6px 10px 4px;background:#fcfdff}
    .rc-chart-legend{display:flex;gap:12px;flex-wrap:wrap;font-size:8.2px;color:#475569;margin-bottom:3px}
    .rc-chart-legend span{display:inline-flex;align-items:center;gap:4px}
    .rc-chart-legend i{display:inline-block;width:8px;height:8px;border-radius:2px}
    .rc-chart-svg{width:100%;height:auto;display:block}
    .insights-grid,.co-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
    .insight-card,.co-card{border:1px solid #d2dceb;border-radius:4px;padding:5.5px 7.5px;background:#f9fbfe}
    .insight-lbl,.co-card span{display:block;font-size:7.5px;font-weight:800;letter-spacing:.07em;color:#64748b;text-transform:uppercase;margin-bottom:2px}
    .insight-card strong,.co-card strong{display:block;font-size:9.6px;color:#10203d;line-height:1.3}
    .insight-card small,.co-card small{display:block;font-size:8.2px;color:#64748b;margin-top:2px;line-height:1.25}
    .conduct-strip{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-top:5px}
    .conduct-strip div{display:flex;align-items:center;justify-content:space-between;gap:6px;border:1px dashed #cbd5e1;border-radius:4px;padding:4px 7px;background:#fff;font-size:8.5px;color:#475569;font-weight:600}
    .conduct-strip i{display:inline-block;width:24px;height:14px;border:1px solid #94a3b8;border-radius:2px;background:#fafcff}
    .trend-val.excellent{color:#116b45}
    .trend-val.good{color:#1e42b8}
    .trend-val.average{color:#8c5d11}
    .trend-val.support{color:#a82c3a}
    .att-matrix{display:grid;grid-template-columns:repeat(6,1fr);gap:5px}
    .att-matrix div{border:1px solid #d2dceb;border-radius:4px;padding:4.5px 6px;text-align:center;background:#fafcff}
    .att-matrix span{display:block;font-size:7.6px;text-transform:uppercase;color:#64748b;font-weight:700}
    .att-matrix strong{display:block;font-size:12px;margin-top:1px;color:#10203d}
    .att-bar-wrap{display:flex;align-items:center;gap:8px;margin-top:5px;font-size:9.2px;color:#475569}
    .att-bar{flex:1;height:5.5px;background:#e4eaf5;border-radius:999px;overflow:hidden}
    .att-bar i{display:block;height:100%;border-radius:999px}
    .monthly-att{display:flex;flex-wrap:wrap;gap:5px;margin-top:5px}
    .month-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border:1px solid #d2dceb;border-radius:999px;background:#f8fafd;font-size:8.6px;color:#10203d}
    .month-chip i{font-style:normal;color:#64748b}
    .c-green{color:#116b45!important}
    .c-amber{color:#8c5d11!important}
    .c-red{color:#a82c3a!important}
    .remarks-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:6px}
    .remark-card{border:1px solid #d2dceb;border-left:3px solid #1e42b8;border-radius:4px;padding:5px 7.5px;background:#fbfcfe}
    .remark-head{display:flex;justify-content:space-between;gap:6px;margin-bottom:2px;font-size:8.2px}
    .remark-cat{font-weight:800;color:#10203d;text-transform:uppercase;letter-spacing:.04em}
    .remark-date{color:#64748b}
    .remark-card p{margin:0;font-size:9.6px;color:#27364f;line-height:1.36}
    .muted-note{margin:3px 0;font-size:9.6px;color:#64748b;font-style:italic}
    .principal-note{margin-top:6px;padding:6.5px 9px;border:1px solid #c5a358;background:#fffdf6;border-radius:4px;font-size:9.6px;color:#10203d;line-height:1.42}
    .note-sep{color:#b68a2e;font-weight:800}
    .rc-grading{border:1px solid #dbe3ef;background:#f8fafd;border-radius:4px;padding:5px 8px;margin-bottom:9px}
    .rc-grading-title{font-size:7.6px;font-weight:800;letter-spacing:.08em;color:#475569;margin-bottom:3px}
    .rc-grading-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:2.5px 8px;font-size:8.6px;color:#334155}
    .rc-policy-line{margin-top:4px;padding-top:3.5px;border-top:1px dashed #cbd5e1;font-size:8px;color:#475569}
    .rc-footer{margin-top:10px}
    .rc-signatures{display:grid;grid-template-columns:1fr 1fr 94px 1fr;gap:10px;align-items:end;margin-top:16px}
    .sig-col{text-align:center}
    .sig-line{border-top:1px solid #475569;margin-bottom:4px}
    .sig-col strong{display:block;font-size:9.6px;color:#10203d}
    .sig-col span{display:block;font-size:8.2px;color:#64748b}
    .sig-seal-col{display:flex;justify-content:center;align-items:center}
    .seal-svg-wrap{display:flex;align-items:center;justify-content:center;opacity:.92}
    .rc-cert-line{margin-top:8px;padding:4.5px 8px;background:#f8fafd;border:1px solid #e2e8f0;border-radius:3px;font-size:8.2px;color:#475569;text-align:center}
    .rc-auth-bar{margin-top:6px;padding-top:4.5px;border-top:1px solid #dbe3ef;display:flex;justify-content:space-between;gap:10px;font-size:7.8px;color:#64748b;font-family:ui-monospace,Consolas,monospace}
    .rc-tear-slip{margin-top:10px;padding-top:6px}
    .tear-line{border-top:1.2px dashed #64748b;text-align:center;position:relative;margin-bottom:6px}
    .tear-line span{position:relative;top:-7px;background:#fff;padding:0 8px;font-size:7.5px;font-weight:800;letter-spacing:.08em;color:#475569}
    .tear-body{font-size:9px;color:#1e293b;line-height:1.45}
    .tear-sigs{display:flex;justify-content:space-between;gap:12px;margin-top:10px;font-size:8.8px;color:#475569}
    .avoid-break{break-inside:avoid;page-break-inside:avoid}
    .page-break{page-break-after:always;break-after:page}
    .page-break:last-child{page-break-after:auto;break-after:auto}
    @page{size:A4 portrait;margin:7.5mm}
    @media print{
      body{background:#fff}
      .no-print{display:none!important}
      .rc-container{padding:0}
      .rc-sheet{max-width:none;margin:0;padding:0;box-shadow:none;border-radius:0}
      .rc-frame{min-height:278mm;display:flex;flex-direction:column}
      .rc-footer{margin-top:auto}
    }
    @media (max-width:700px){
      .rc-toolbar{flex-direction:column;align-items:stretch}
      .rc-kpis,.insights-grid,.co-grid,.conduct-strip{grid-template-columns:repeat(2,1fr)}
      .att-matrix{grid-template-columns:repeat(3,1fr)}
      .remarks-grid,.split-strip{grid-template-columns:1fr}
      .rc-signatures{grid-template-columns:1fr 1fr}
      .rc-grading-grid{grid-template-columns:repeat(2,1fr)}
      .rc-doc-ref{border-left:0;padding-left:0}
    }
  `;

  function renderOfficialReportCards(data, opts = {}, targetWindow = null) {
    const win = targetWindow || window.open('', '_blank');
    if (!win) {
      Arix.toast('Allow pop-ups in your browser to preview and print report cards.', 'error');
      return false;
    }
    try { win.opener = null; } catch {}
    const schoolName = data.school?.name || opts.school?.name || 'ArixSchool';
    const clsName = classLabel(data.classInfo);
    const title = `${schoolName} · ${clsName} · Official Report Cards`;
    const bodyHtml = buildOfficialReportHtml(data, opts);
    const fullHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${REPORT_CSS}</style></head><body>${bodyHtml}</body></html>`;

    win.document.open();
    win.document.write(fullHtml);
    win.document.close();

    // Bind non-inline event listeners from parent (100% CSP compliant)
    const bindControls = () => {
      try {
        const printBtn = win.document.getElementById('rc-print-btn');
        if (printBtn && !printBtn.dataset.bound) {
          printBtn.dataset.bound = '1';
          printBtn.addEventListener('click', () => { try { win.focus(); win.print(); } catch {} });
        }
        const closeBtn = win.document.getElementById('rc-close-btn');
        if (closeBtn && !closeBtn.dataset.bound) {
          closeBtn.dataset.bound = '1';
          closeBtn.addEventListener('click', () => { try { win.close(); } catch {} });
        }
        const broadBtn = win.document.getElementById('rc-export-broadsheet');
        if (broadBtn && !broadBtn.dataset.bound) {
          broadBtn.dataset.bound = '1';
          broadBtn.addEventListener('click', () => exportBroadsheetCsv(data, opts));
        }
        const saveHtmlBtn = win.document.getElementById('rc-save-html');
        if (saveHtmlBtn && !saveHtmlBtn.dataset.bound) {
          saveHtmlBtn.dataset.bound = '1';
          saveHtmlBtn.addEventListener('click', () => {
            const clsSlug = String(data.classInfo?.name || 'transcript').toLowerCase().replace(/[^a-z0-9]+/g, '-');
            const archiveHtml = fullHtml.replace(/<div class="rc-toolbar no-print">[\s\S]*?<\/div><main/, '<main');
            const blob = new Blob([archiveHtml], { type: 'text/html;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = win.document.createElement('a');
            a.href = url;
            a.download = `arixschool-official-report-card-${clsSlug}.html`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1200);
          });
        }
        const jumpSel = win.document.getElementById('rc-jump-select');
        const singleToggle = win.document.getElementById('rc-single-only');
        const applyFocusFilter = () => {
          const onlySelected = Boolean(singleToggle && singleToggle.checked);
          const selectedId = jumpSel ? jumpSel.value : '';
          win.document.querySelectorAll('.rc-sheet').forEach(sheet => {
            sheet.classList.toggle('rc-hidden', onlySelected && sheet.id !== selectedId);
          });
        };
        if (jumpSel && !jumpSel.dataset.bound) {
          jumpSel.dataset.bound = '1';
          jumpSel.addEventListener('change', () => {
            applyFocusFilter();
            const target = win.document.getElementById(jumpSel.value);
            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          });
        }
        if (singleToggle && !singleToggle.dataset.bound) {
          singleToggle.dataset.bound = '1';
          singleToggle.addEventListener('change', applyFocusFilter);
        }
      } catch {}
    };
    bindControls();
    if (opts.autoPrint !== false) {
      setTimeout(() => {
        bindControls();
        try { win.focus(); win.print(); } catch {}
      }, 300);
    }
    return true;
  }

  // Self-service Official Report Card modal for Students & Parents
  function openForSelf(config = {}) {
    const studentId = config.studentId || '';
    const studentName = config.studentName || 'Student';
    const body = `
      <form id="rc-self-form" class="rc-studio">
        <div class="notice">Generate an official, verified academic transcript for <strong>${esc(studentName)}</strong>.</div>
        <div class="rc-studio-group" style="margin-top:14px">
          <label class="rc-studio-label">Results to include</label>
          <div class="rc-seg three" role="radiogroup" aria-label="Assessment type filter">
            <label class="rc-seg-opt">
              <input type="radio" name="assessmentType" value="both" checked>
              <span><strong>Exams &amp; Tests</strong><small>Full combined transcript</small></span>
            </label>
            <label class="rc-seg-opt">
              <input type="radio" name="assessmentType" value="exam">
              <span><strong>Exams Only</strong><small>Formal examinations</small></span>
            </label>
            <label class="rc-seg-opt">
              <input type="radio" name="assessmentType" value="test">
              <span><strong>Tests Only</strong><small>Unit &amp; class tests</small></span>
            </label>
          </div>
        </div>
        <div class="form-grid" style="margin-top:14px">
          <div class="field"><label for="rc-self-from">From date (optional)</label><input id="rc-self-from" name="from" type="date"></div>
          <div class="field"><label for="rc-self-to">To date (optional)</label><input id="rc-self-to" name="to" type="date"></div>
        </div>
        <div class="form-actions" style="margin-top:16px">
          <button type="submit" class="btn">Open Official Report Card</button>
          <button type="button" class="btn secondary" id="rc-self-cancel">Cancel</button>
        </div>
      </form>`;
    Arix.modal('Official Report Card', body);
    const form = document.getElementById('rc-self-form');
    document.getElementById('rc-self-cancel').onclick = Arix.closeModal;
    form.onsubmit = async e => {
      e.preventDefault();
      const assessmentType = form.elements.assessmentType.value;
      const from = form.elements.from.value || '';
      const to = form.elements.to.value || '';
      if (from && to && from > to) { Arix.toast('Start date cannot be after end date.', 'error'); return; }
      const previewWin = window.open('', '_blank');
      if (!previewWin) { Arix.toast('Allow pop-ups to preview and print your official report card.', 'error'); return; }
      try {
        previewWin.document.open();
        previewWin.document.write('<!doctype html><html><head><meta charset="utf-8"><title>Preparing Official Report Card…</title><style>body{font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#eef2f8;color:#10203d}.box{background:#fff;padding:28px 34px;border-radius:14px;border:1px solid #d2dceb;text-align:center;box-shadow:0 12px 30px rgba(16,32,61,.08)}h2{margin:0 0 6px;font-size:18px}p{margin:0;color:#64748b;font-size:13px}</style></head><body><div class="box"><h2>Preparing Official Report Card…</h2><p>Compiling verified marks, CGPA, subject profile &amp; attendance.</p></div></body></html>');
        previewWin.document.close();
      } catch {}
      Arix.setBusy(form, true, 'Generating transcript…');
      try {
        const payload = { assessmentType };
        if (studentId) payload.studentId = studentId;
        if (from) payload.from = from;
        if (to) payload.to = to;
        const res = await Arix.api('report_card_data', payload);
        const ok = renderOfficialReportCards(res.data, {
          school: config.school,
          assessmentType,
          showBenchmarks: true,
          showChart: true,
          showInsights: true,
          showCoScholastic: true,
          showRank: false,
          showDetails: true,
          showAttendanceRemarks: true,
          showGradingScale: true,
          showParentSlip: false,
          from,
          to
        }, previewWin);
        if (ok) {
          Arix.closeModal();
          Arix.toast('Official report card ready.', 'success');
        }
      } catch (err) {
        try { previewWin.close(); } catch {}
        Arix.toast(err.message || 'Could not generate report card.', 'error');
      } finally {
        Arix.setBusy(form, false);
      }
    };
  }

  function openModal(config = {}) {
    const classes = config.classes || [];
    const allStudents = config.students || [];
    const defaultStudentId = config.defaultStudentId || '';
    const matchedStudent = defaultStudentId ? allStudents.find(s => s.id === defaultStudentId) : null;
    const defaultClassId = config.defaultClassId || matchedStudent?.profile?.class_id || matchedStudent?.class?.id || (classes.length === 1 ? classes[0].id : '');
    const defaultScope = defaultStudentId ? 'student' : 'class';
    const savedPrefs = loadSchoolPrefs(config.school?.school_code);

    if (!classes.length && !allStudents.length) {
      Arix.toast('Create a class and add students before generating report cards.', 'error');
      return;
    }

    const body = `
      <form id="rc-studio-form" class="rc-studio">
        <div class="rc-studio-group">
          <label class="rc-studio-label">1. Generate for</label>
          <div class="rc-seg" role="radiogroup" aria-label="Report card scope">
            <label class="rc-seg-opt">
              <input type="radio" name="scope" value="class" ${defaultScope === 'class' ? 'checked' : ''}>
              <span><strong>Entire Class</strong><small>Batch print + Broadsheet CSV</small></span>
            </label>
            <label class="rc-seg-opt">
              <input type="radio" name="scope" value="student" ${defaultScope === 'student' ? 'checked' : ''}>
              <span><strong>Single Student</strong><small>Individual official transcript</small></span>
            </label>
          </div>
        </div>

        <div class="form-grid" style="margin-top:14px">
          <div class="field" id="rc-class-field">
            <label for="rc-class-select">Class</label>
            <select id="rc-class-select" name="classId" required>
              <option value="">Choose class…</option>
              ${classes.map(c => `<option value="${esc(c.id)}" ${c.id === defaultClassId ? 'selected' : ''}>${esc(classLabel(c))}</option>`).join('')}
            </select>
          </div>
          <div class="field ${defaultScope === 'student' ? '' : 'hidden'}" id="rc-student-field">
            <label for="rc-student-select">Student</label>
            <select id="rc-student-select" name="studentId" ${defaultScope === 'student' ? 'required' : ''}></select>
          </div>
        </div>

        <div class="rc-studio-group" style="margin-top:14px">
          <label class="rc-studio-label">2. Results to include</label>
          <div class="rc-seg three" role="radiogroup" aria-label="Assessment type filter">
            <label class="rc-seg-opt">
              <input type="radio" name="assessmentType" value="both" checked>
              <span><strong>Exams &amp; Tests</strong><small>Full combined transcript</small></span>
            </label>
            <label class="rc-seg-opt">
              <input type="radio" name="assessmentType" value="exam">
              <span><strong>Exams Only</strong><small>Formal examination marks</small></span>
            </label>
            <label class="rc-seg-opt">
              <input type="radio" name="assessmentType" value="test">
              <span><strong>Tests Only</strong><small>Unit &amp; class tests</small></span>
            </label>
          </div>
        </div>

        <div class="form-grid" style="margin-top:14px">
          <div class="field">
            <label for="rc-title-input">Official Report Title / Term</label>
            <input id="rc-title-input" name="reportTitle" maxlength="100" value="Official Academic Progress & Achievement Report" placeholder="e.g. Annual Examination Report Card">
          </div>
          <div class="field">
            <label for="rc-session-input">Academic Session</label>
            <input id="rc-session-input" name="academicSession" maxlength="30" value="${esc(defaultAcademicSession())}" placeholder="e.g. 2026–27">
          </div>
        </div>

        <div class="rc-studio-checks" style="margin-top:14px">
          <label><input type="checkbox" name="showBenchmarks" checked><span>Class Avg, Highest &amp; Variance</span></label>
          <label><input type="checkbox" name="showChart" checked><span>Visual Subject Bar Chart</span></label>
          <label><input type="checkbox" name="showInsights" checked><span>Diagnostic Academic Insights</span></label>
          <label><input type="checkbox" name="showCoScholastic" checked><span>Co-Scholastic &amp; Conduct Matrix</span></label>
          <label><input type="checkbox" name="showRank"><span>Include Class Rank &amp; Percentile</span></label>
          <label><input type="checkbox" name="showDetails" checked><span>Detailed Assessment Register</span></label>
          <label><input type="checkbox" name="showAttendanceRemarks" checked><span>Attendance (Monthly) &amp; Remarks</span></label>
          <label><input type="checkbox" name="showParentSlip"><span>Parent Acknowledgement Tear-Off Slip</span></label>
        </div>

        <details class="rc-advanced" style="margin-top:12px">
          <summary>Official letterhead, date range &amp; promotion declaration (optional)</summary>
          <div class="form-grid" style="margin-top:10px">
            <div class="field">
              <label for="rc-affiliation">Affiliation / Board / Motto</label>
              <input id="rc-affiliation" name="affiliationLine" maxlength="140" value="${esc(savedPrefs.affiliationLine || '')}" placeholder="e.g. Affiliated to CBSE · Affiliation No. 123456">
            </div>
            <div class="field">
              <label for="rc-address">School Address / Campus</label>
              <input id="rc-address" name="schoolAddress" maxlength="160" value="${esc(savedPrefs.schoolAddress || '')}" placeholder="e.g. Main Campus, Ahmedabad, Gujarat">
            </div>
            <div class="field">
              <label for="rc-from-date">From date (optional)</label>
              <input id="rc-from-date" name="from" type="date">
            </div>
            <div class="field">
              <label for="rc-to-date">To date (optional)</label>
              <input id="rc-to-date" name="to" type="date">
            </div>
            <div class="field">
              <label for="rc-promo">Promotion / Result Declaration</label>
              <select id="rc-promo" name="promotionStatus">
                <option value="">None</option>
                <option value="Promoted to Next Grade">Promoted to Next Grade</option>
                <option value="Promoted with Academic Support">Promoted with Academic Support</option>
                <option value="Mid-Term Progress Evaluation">Mid-Term Progress Evaluation</option>
                <option value="Under Academic Review">Under Academic Review</option>
              </select>
            </div>
            <div class="field">
              <label for="rc-reopen">Next Term / Reopens On</label>
              <input id="rc-reopen" name="reopenDate" type="date">
            </div>
            <div class="field full">
              <label for="rc-general-note">Principal / Institutional Note (optional)</label>
              <input id="rc-general-note" name="generalNote" maxlength="300" placeholder="e.g. Congratulations on your consistent effort this term.">
            </div>
          </div>
        </details>

        <div id="rc-selection-summary" class="notice" style="margin-top:14px"></div>

        <div class="form-actions" style="margin-top:16px">
          <button type="submit" class="btn" id="rc-generate-btn">Generate Official Report Card</button>
          <button type="button" class="btn secondary" id="rc-cancel-btn">Cancel</button>
        </div>
      </form>`;

    Arix.modal('Official Report Card Studio', body);

    const form = document.getElementById('rc-studio-form');
    const classSel = document.getElementById('rc-class-select');
    const studentField = document.getElementById('rc-student-field');
    const studentSel = document.getElementById('rc-student-select');
    const titleInput = document.getElementById('rc-title-input');
    const summaryEl = document.getElementById('rc-selection-summary');
    let titleEditedByUser = false;

    titleInput.addEventListener('input', () => { titleEditedByUser = true; });
    document.getElementById('rc-cancel-btn').onclick = Arix.closeModal;

    function populateStudents(preserveId) {
      const clsId = classSel.value;
      const list = allStudents
        .filter(s => (!clsId || s.profile?.class_id === clsId || s.class?.id === clsId))
        .slice()
        .sort((a, b) => {
          const ra = Number(a.profile?.roll_no);
          const rb = Number(b.profile?.roll_no);
          if (Number.isFinite(ra) && Number.isFinite(rb) && ra !== rb) return ra - rb;
          return String(a.full_name || '').localeCompare(String(b.full_name || ''));
        });
      studentSel.innerHTML = `<option value="">Choose student…</option>` + list.map(s => {
        const roll = s.profile?.roll_no ? `Roll ${s.profile.roll_no} · ` : '';
        return `<option value="${esc(s.id)}">${esc(s.full_name)} (${esc(roll)}${esc(s.login_id)})</option>`;
      }).join('');
      if (preserveId && list.some(s => s.id === preserveId)) {
        studentSel.value = preserveId;
      } else if (list.length === 1) {
        studentSel.value = list[0].id;
      }
      updateSummary();
    }

    function updateSummary() {
      const scope = form.elements.scope.value;
      const mode = modeMeta(form.elements.assessmentType.value);
      const cls = classes.find(c => c.id === classSel.value);
      const stu = allStudents.find(s => s.id === studentSel.value);
      const classCount = allStudents.filter(s => s.profile?.class_id === classSel.value || s.class?.id === classSel.value).length;

      if (scope === 'student') {
        summaryEl.textContent = stu
          ? `Ready to generate 1 official transcript for ${stu.full_name} (${mode.badge.toLowerCase()}).`
          : 'Select a class and student to generate an individual official report card.';
      } else {
        summaryEl.textContent = cls
          ? `Ready to generate official transcripts for ${classCount || 'all'} student${classCount === 1 ? '' : 's'} in ${classLabel(cls)} (${mode.badge.toLowerCase()}).`
          : 'Select a class to generate batch official report cards.';
      }
    }

    form.querySelectorAll('input[name="scope"]').forEach(radio => {
      radio.addEventListener('change', () => {
        const isSingle = form.elements.scope.value === 'student';
        studentField.classList.toggle('hidden', !isSingle);
        studentSel.required = isSingle;
        if (isSingle) populateStudents(studentSel.value || defaultStudentId);
        updateSummary();
      });
    });

    form.querySelectorAll('input[name="assessmentType"]').forEach(radio => {
      radio.addEventListener('change', () => {
        if (!titleEditedByUser) {
          titleInput.value = modeMeta(form.elements.assessmentType.value).defaultTitle;
        }
        updateSummary();
      });
    });

    classSel.addEventListener('change', () => populateStudents(''));
    studentSel.addEventListener('change', updateSummary);

    populateStudents(defaultStudentId);

    form.onsubmit = async e => {
      e.preventDefault();
      const scope = form.elements.scope.value;
      const classId = classSel.value;
      const studentId = scope === 'student' ? studentSel.value : '';
      const assessmentType = form.elements.assessmentType.value;
      const from = form.elements.from.value || '';
      const to = form.elements.to.value || '';
      const affiliationLine = form.elements.affiliationLine.value.trim();
      const schoolAddress = form.elements.schoolAddress.value.trim();

      if (!classId) { Arix.toast('Please choose a class.', 'error'); return; }
      if (scope === 'student' && !studentId) { Arix.toast('Please choose a student.', 'error'); return; }
      if (from && to && from > to) { Arix.toast('Start date cannot be after end date.', 'error'); return; }

      saveSchoolPrefs(config.school?.school_code, { affiliationLine, schoolAddress });

      const previewWin = window.open('', '_blank');
      if (!previewWin) {
        Arix.toast('Allow pop-ups to preview and print official report cards.', 'error');
        return;
      }
      try {
        previewWin.document.open();
        previewWin.document.write('<!doctype html><html><head><meta charset="utf-8"><title>Preparing Official Report Cards…</title><style>body{font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#eef2f8;color:#10203d}.box{background:#fff;padding:28px 34px;border-radius:14px;border:1px solid #d2dceb;text-align:center;box-shadow:0 12px 30px rgba(16,32,61,.08)}h2{margin:0 0 6px;font-size:18px}p{margin:0;color:#64748b;font-size:13px}</style></head><body><div class="box"><h2>Preparing Official Report Cards…</h2><p>Compiling verified marks, CGPA, subject charts, co-scholastic indicators &amp; signed verification codes.</p></div></body></html>');
        previewWin.document.close();
      } catch {}

      Arix.setBusy(form, true, 'Generating report cards…');
      try {
        const payload = { classId, assessmentType };
        if (studentId) payload.studentId = studentId;
        if (from) payload.from = from;
        if (to) payload.to = to;

        const res = await Arix.api('report_card_data', payload);
        const ok = renderOfficialReportCards(res.data, {
          school: config.school,
          assessmentType,
          reportTitle: titleInput.value.trim(),
          academicSession: form.elements.academicSession.value.trim(),
          affiliationLine,
          schoolAddress,
          promotionStatus: form.elements.promotionStatus.value,
          reopenDate: form.elements.reopenDate.value,
          generalNote: form.elements.generalNote.value.trim(),
          showBenchmarks: form.elements.showBenchmarks.checked,
          showChart: form.elements.showChart.checked,
          showInsights: form.elements.showInsights.checked,
          showCoScholastic: form.elements.showCoScholastic.checked,
          showRank: form.elements.showRank.checked,
          showDetails: form.elements.showDetails.checked,
          showAttendanceRemarks: form.elements.showAttendanceRemarks.checked,
          showGradingScale: true,
          showParentSlip: form.elements.showParentSlip.checked,
          from,
          to
        }, previewWin);
        if (ok) {
          Arix.closeModal();
          Arix.toast(`Official report card${(res.data?.students?.length || 1) === 1 ? '' : 's'} ready.`, 'success');
        }
      } catch (err) {
        try { previewWin.close(); } catch {}
        Arix.toast(err.message || 'Could not generate report cards. Please try again.', 'error');
      } finally {
        Arix.setBusy(form, false);
      }
    };
  }

  window.ArixReportCard = {
    openModal, openForSelf, renderOfficialReportCards, buildOfficialReportHtml,
    exportBroadsheetCsv, gradeMeta, verificationCode
  };
})();
