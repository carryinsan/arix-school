'use strict';
const crypto = require('node:crypto');
const {
  fail, getClient, assertSecrets, json, parseBody, assertPost, assertOrigin,
  clientIp, rateLimit, hashPassword, randomId, randomPassword,
  getSessionUser, invalidateUserSessions, getSchoolReadEpoch, bumpSchoolReadEpoch, requireUser, textField, safeSearchToken, validUuid,
  transcriptSignature, audit, sendError
} = require('../lib/security');
const {
  notifyStudentsAndParents,
  notifyStudentsAndParentsDetailed,
  insertBatchDetailed,
  notifyRoles,
  safeText
} = require('../lib/notifications');
const {
  canRoleViewCalendarRecord,
  filterPublishedScores,
  assessmentTitleOf,
  assessmentMaxMarksOf,
  scoreMarksOf
} = require('../lib/visibility');
const { parseXlsxBase64 } = require('../lib/xlsx');
const { runSmartRemindersForSchool } = require('../lib/reminders');
const { LruTtlCache } = require('../lib/scale-engine');
const v2ReadCache = new LruTtlCache({ maxEntries: 1500, defaultTtlMs: 5000 });
const {
  packModuleData,
  unpackModuleData,
  unpackModuleRow,
  unpackModuleRows,
  isInternalStorageRow,
  COLD_BUNDLE_MODULES,
  readAttendanceMerged,
  readAssessmentScoresMerged,
  readStudentRemarksMerged,
  readLibraryLoansMerged,
  readModuleRecordsMerged,
  readAuditEventsMerged,
  estimateSchoolStorageStats,
  runStorageOptimizationForSchool
} = require('../lib/storage-optimizer');

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function addDaysIso(isoDate, deltaDays) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function weekdayName(isoDate) {
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const d = new Date(`${isoDate}T12:00:00Z`);
  return names[d.getUTCDay()] || 'Monday';
}

function validDateStr(v, label = 'Date') {
  const s = textField(v, label, 10, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) !== s) {
    fail(400, `${label} must be a valid YYYY-MM-DD date.`);
  }
  return s;
}

function isMissingSchemaError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '').toLowerCase();
  return code === '42P01' || code === 'PGRST205' || code === '42703' || msg.includes('does not exist') || msg.includes('could not find the table');
}

function normalizeModuleRows(rows) {
  if (!Array.isArray(rows) || !rows.length) return rows || [];
  let hasPackedOrSys = false;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r && (isInternalStorageRow(r) || (r.data && typeof r.data === 'object' && (r.data._b || r.data._z || r.data._k)))) {
      hasPackedOrSys = true;
      break;
    }
  }
  if (!hasPackedOrSys) return rows;
  return unpackModuleRows(rows.filter(r => !isInternalStorageRow(r)));
}

async function qRows(q, label) {
  const { data, error } = await q;
  if (error) {
    console.error(`[ArixSchool v2] ${label}:`, error.code || error.message);
    throw new Error(`${label} failed`);
  }
  return normalizeModuleRows(data || []);
}

async function qRowsOptional(q, label) {
  try {
    const { data, error } = await q;
    if (error) {
      if (isMissingSchemaError(error)) return [];
      console.error(`[ArixSchool v2] ${label}:`, error.code || error.message);
      return [];
    }
    return normalizeModuleRows(data || []);
  } catch (err) {
    console.error(`[ArixSchool v2] ${label}:`, err && err.message ? err.message : err);
    return [];
  }
}

async function qOneOptional(q, label) {
  try {
    const { data, error } = await q;
    if (error) return null;
    return data ? unpackModuleRow(data) : null;
  } catch {
    return null;
  }
}

async function qRowsInChunks(buildQuery, rawIds, label, chunkSize = 80) {
  const ids = [...new Set((rawIds || []).filter(Boolean))];
  if (!ids.length) return [];
  if (ids.length <= chunkSize) return qRows(buildQuery(ids), label);
  const batches = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    batches.push(qRows(buildQuery(ids.slice(i, i + chunkSize)), label));
  }
  const results = await Promise.all(batches);
  return results.flat();
}

async function qOne(q, label) {
  const { data, error } = await q;
  if (error) {
    console.error(`[ArixSchool v2] ${label}:`, error.code || error.message);
    throw new Error(`${label} failed`);
  }
  return data ? unpackModuleRow(data) : data;
}

async function linkedStudentIds(db, user) {
  if (user.role === 'student') return [user.id];
  if (user.role !== 'parent') return [];
  const rows = await qRows(
    db.from('parent_student_links').select('student_id').eq('school_id', user.school_id).eq('parent_id', user.id).limit(50),
    'linked children'
  );
  return rows.map(r => r.student_id);
}

async function teacherClassIds(db, user) {
  if (user.role === 'principal') {
    const rows = await qRows(db.from('school_classes').select('id').eq('school_id', user.school_id).limit(1000), 'all classes');
    return rows.map(r => r.id);
  }
  if (user.role !== 'teacher') return [];
  const [a, s] = await Promise.all([
    qRows(db.from('teacher_class_assignments').select('class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher classes'),
    qRows(db.from('school_subjects').select('class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher subjects')
  ]);
  return [...new Set([...a, ...s].map(r => r.class_id))];
}

/**
 * Returns the exact set of subject IDs (and class:subject pairs) assigned to a teacher.
 * Used to strictly validate teacher-to-class-to-subject authorization on gradebook reads/writes.
 */
async function teacherAuthorizedSubjects(db, user, classId = null) {
  if (user.role !== 'teacher') return { subjectIds: new Set(), classSubjectPairs: new Set() };
  let q = db.from('school_subjects').select('id,class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000);
  if (classId) q = q.eq('class_id', classId);
  const rows = await qRows(q, 'teacher authorized subjects');
  return {
    subjectIds: new Set(rows.map(r => r.id)),
    classSubjectPairs: new Set(rows.map(r => `${r.class_id}:${r.id}`))
  };
}

function isMissingRpcError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '').toLowerCase();
  return code === '42883' || code === 'PGRST202' || msg.includes('could not find the function') || msg.includes('does not exist');
}

function canonicalBackupChecksum(payload) {
  const hash = crypto.createHash('sha256');
  const keys = Object.keys(payload).filter(k => k !== 'checksum' && k !== 'signature' && k !== 'ok').sort();
  for (const k of keys) {
    hash.update(k);
    hash.update(':');
    hash.update(JSON.stringify(payload[k]));
    hash.update('\n');
  }
  return hash.digest('hex');
}

async function fetchAllSchoolRows(db, table, selectCols, schoolId, label, maxRows = 25000) {
  const PAGE = 1000;
  const all = [];
  let from = 0;
  while (from < maxRows) {
    let q = db.from(table).select(selectCols).eq('school_id', schoolId);
    if (typeof q.range === 'function') {
      q = q.range(from, from + PAGE - 1);
    } else {
      q = q.limit(PAGE);
    }
    const { data, error } = await q;
    if (error) {
      // Optional tables (e.g. period_attendance / teacher_edit_permissions if not provisioned) return empty gracefully
      const code = String(error.code || '');
      if (code === '42P01' || code === 'PGRST205') return [];
      console.error(`[ArixSchool v2] ${label}:`, error.code || error.message);
      throw new Error(`${label} failed`);
    }
    const batch = data || [];
    all.push(...batch);
    if (batch.length < PAGE || typeof q.range !== 'function') break;
    from += PAGE;
  }
  return all;
}

function classNameOf(c) {
  if (!c) return 'Class';
  return c.section ? `${c.name} · ${c.section}` : c.name;
}

// ============================================================
// 1. PERSONALISED TODAY DASHBOARD (Section 2.1)
// ============================================================
async function todayDashboard(db, user) {
  const today = todayIso();
  const in30Days = addDaysIso(today, 30);
  const past14Days = addDaysIso(today, -14);
  const dayName = weekdayName(today);

  if (user.role === 'principal') {
    const [classes, profiles, students, todayAtt, recentAtt, assessments, scores, moduleRows, feeInvoices, auditRows] = await Promise.all([
      qRows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).order('name').limit(500), 'classes'),
      qRows(db.from('student_profiles').select('user_id,class_id,roll_no').eq('school_id', user.school_id).limit(2000), 'profiles'),
      qRows(db.from('school_users').select('id,full_name,login_id,active').eq('school_id', user.school_id).eq('role', 'student').eq('active', true).limit(2000), 'students'),
      qRows(db.from('attendance').select('class_id,student_id,status').eq('school_id', user.school_id).eq('attendance_date', today).limit(3000), 'today att'),
      qRows(db.from('attendance').select('student_id,status,attendance_date').eq('school_id', user.school_id).gte('attendance_date', past14Days).limit(5000), 'recent att').then(hot => readAttendanceMerged(db, user.school_id, hot, { fromDate: past14Days, limit: 5000 })),
      qRows(db.from('assessments').select('*').eq('school_id', user.school_id).order('assessment_date', { ascending: false }).limit(200), 'assessments'),
      qRows(db.from('assessment_scores').select('*').eq('school_id', user.school_id).limit(5000), 'scores').then(hot => readAssessmentScoresMerged(db, user.school_id, hot, { limit: 5000 })),
      qRowsOptional(db.from('school_module_records').select('id,module_key,title,data,status,student_id,class_id,created_at,updated_at').eq('school_id', user.school_id).neq('status', 'archived').in('module_key', ['leave', 'expenses', 'admissions', 'documents', 'staff_hr', 'parent_requests', 'report_cards', 'inventory']).order('created_at', { ascending: false }).limit(400), 'module queue'),
      qRowsOptional(db.from('fee_invoices').select('id,invoice_no,student_id,fee_head,amount,discount_amount,due_date,status').eq('school_id', user.school_id).neq('status', 'paid').neq('status', 'cancelled').limit(500), 'outstanding fees'),
      qRowsOptional(db.from('audit_events').select('id,action,entity_type,created_at,metadata').eq('school_id', user.school_id).order('created_at', { ascending: false }).limit(15), 'recent activity')
    ]);

    const activeStudentIds = new Set(students.map(s => s.id));
    const studentById = new Map(students.map(s => [s.id, s]));
    const classById = new Map(classes.map(c => [c.id, c]));
    const studentsByClass = new Map();
    for (const p of profiles) {
      if (!activeStudentIds.has(p.user_id)) continue;
      if (!studentsByClass.has(p.class_id)) studentsByClass.set(p.class_id, []);
      studentsByClass.get(p.class_id).push(p.user_id);
    }

    // Classes with incomplete attendance today
    const markedByClass = new Map();
    for (const a of todayAtt) {
      markedByClass.set(a.class_id, (markedByClass.get(a.class_id) || 0) + 1);
    }
    const incompleteAttendance = classes
      .filter(c => {
        const total = (studentsByClass.get(c.id) || []).length;
        return total > 0 && (markedByClass.get(c.id) || 0) < total;
      })
      .map(c => ({
        classId: c.id,
        className: classNameOf(c),
        marked: markedByClass.get(c.id) || 0,
        total: (studentsByClass.get(c.id) || []).length
      }));

    // Assessments awaiting marks
    const scoresByAssessment = new Map();
    for (const sc of scores) {
      scoresByAssessment.set(sc.assessment_id, (scoresByAssessment.get(sc.assessment_id) || 0) + 1);
    }
    const assessmentsAwaitingMarks = assessments
      .filter(a => {
        const total = (studentsByClass.get(a.class_id) || []).length;
        return total > 0 && (scoresByAssessment.get(a.id) || 0) < total;
      })
      .slice(0, 12)
      .map(a => ({
        id: a.id,
        title: assessmentTitleOf(a),
        classId: a.class_id,
        className: classNameOf(classById.get(a.class_id)),
        entered: scoresByAssessment.get(a.id) || 0,
        total: (studentsByClass.get(a.class_id) || []).length,
        date: a.assessment_date
      }));

    // Students with declining attendance (>=3 absences in 14d) or low marks (<45%)
    const absences14 = new Map();
    for (const r of recentAtt) {
      if (r.status === 'absent') absences14.set(r.student_id, (absences14.get(r.student_id) || 0) + 1);
    }
    const assessmentMap = new Map(assessments.map(a => [a.id, a]));
    const studentPctAcc = new Map();
    for (const sc of scores) {
      const a = assessmentMap.get(sc.assessment_id);
      const maxM = assessmentMaxMarksOf(a);
      const obtained = scoreMarksOf(sc);
      if (!a || !maxM || obtained === null) continue;
      const entry = studentPctAcc.get(sc.student_id) || { sum: 0, count: 0 };
      entry.sum += (obtained / maxM) * 100;
      entry.count += 1;
      studentPctAcc.set(sc.student_id, entry);
    }
    const studentsAtRisk = [];
    for (const s of students) {
      const abs = absences14.get(s.id) || 0;
      const perf = studentPctAcc.get(s.id);
      const avgPct = perf && perf.count >= 2 ? Math.round(perf.sum / perf.count) : null;
      if (abs >= 3 || (avgPct !== null && avgPct < 45)) {
        const prof = profiles.find(p => p.user_id === s.id);
        studentsAtRisk.push({
          studentId: s.id,
          name: s.full_name,
          className: classNameOf(classById.get(prof?.class_id)),
          absences14d: abs,
          avgPercent: avgPct,
          reason: abs >= 3 && avgPct !== null && avgPct < 45 ? 'Repeated absences & low marks' : abs >= 3 ? `${abs} absences in 14 days` : `Average ${avgPct}%`
        });
      }
    }

    const pendingApprovals = [];
    const admissionsAwaiting = [];
    const leaveRequests = [];
    const expiringDocs = [];
    for (const r of moduleRows) {
      const d = r.data || {};
      if (r.module_key === 'leave' && (d.status === 'submitted' || r.status === 'submitted')) {
        leaveRequests.push({ id: r.id, title: r.title, from: d.start_date, to: d.end_date, leaveType: d.leave_type, reason: d.reason });
        pendingApprovals.push({ id: r.id, module: 'leave', type: 'Leave request', title: r.title, detail: `${d.leave_type || 'Leave'} (${d.start_date || ''} to ${d.end_date || ''})`, createdAt: r.created_at });
      }
      if (r.module_key === 'expenses' && d.approval_status === 'pending') {
        pendingApprovals.push({ id: r.id, module: 'expenses', type: 'Expense', title: r.title, detail: `₹${Number(d.amount || 0).toFixed(2)} · ${d.payee || ''}`, createdAt: r.created_at });
      }
      if (r.module_key === 'parent_requests' && (d.approval_status === 'pending' || !d.approval_status)) {
        pendingApprovals.push({ id: r.id, module: 'parent_requests', type: 'Parent request', title: r.title, detail: `${(d.request_type || '').replaceAll('_', ' ')}`, createdAt: r.created_at });
      }
      if (r.module_key === 'report_cards' && d.status === 'moderation') {
        pendingApprovals.push({ id: r.id, module: 'report_cards', type: 'Report card', title: r.title, detail: `${d.academic_year || ''} · ${d.term || ''}`, createdAt: r.created_at });
      }
      if (r.module_key === 'inventory' && d.approval_status === 'pending') {
        pendingApprovals.push({ id: r.id, module: 'inventory', type: 'Purchase / stock', title: r.title, detail: `${d.category || ''} · Qty ${d.quantity ?? ''}`, createdAt: r.created_at });
      }
      if (r.module_key === 'admissions' && ['enquiry', 'submitted', 'under_review'].includes(d.status)) {
        admissionsAwaiting.push({ id: r.id, applicant: d.applicant_name || r.title, grade: d.grade_applying, status: d.status, date: d.application_date || r.created_at });
      }
      if ((r.module_key === 'documents' && d.expiry_date && d.expiry_date <= in30Days) || (r.module_key === 'staff_hr' && d.document_expiry && d.document_expiry <= in30Days)) {
        const exp = d.expiry_date || d.document_expiry;
        expiringDocs.push({ id: r.id, module: r.module_key, title: r.title, expiryDate: exp, expired: exp < today });
      }
    }

    return {
      ok: true,
      role: 'principal',
      date: today,
      dayName,
      pendingApprovals: pendingApprovals.slice(0, 20),
      incompleteAttendance,
      assessmentsAwaitingMarks,
      studentsAtRisk: studentsAtRisk.slice(0, 15),
      admissionsAwaiting: admissionsAwaiting.slice(0, 15),
      outstandingFeesCount: feeInvoices.length,
      outstandingFeesTotal: Math.round(feeInvoices.reduce((s, i) => s + Math.max(0, Number(i.amount || 0) - Number(i.discount_amount || 0)), 0) * 100) / 100,
      leaveRequests: leaveRequests.slice(0, 15),
      expiringDocs: expiringDocs.slice(0, 15),
      recentActivity: auditRows.slice(0, 10)
    };
  }

  if (user.role === 'teacher') {
    const classIds = await teacherClassIds(db, user);
    const [classes, profiles, todayAtt, recentAtt, rawAssessments, scores, modRows, teacherAuthSubj] = await Promise.all([
      classIds.length ? qRows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).in('id', classIds).order('name').limit(200), 'classes') : Promise.resolve([]),
      classIds.length ? qRows(db.from('student_profiles').select('user_id,class_id,roll_no').eq('school_id', user.school_id).in('class_id', classIds).limit(1000), 'profiles') : Promise.resolve([]),
      classIds.length ? qRows(db.from('attendance').select('class_id,student_id,status').eq('school_id', user.school_id).in('class_id', classIds).eq('attendance_date', today).limit(1000), 'today att') : Promise.resolve([]),
      classIds.length ? qRows(db.from('attendance').select('student_id,status,attendance_date').eq('school_id', user.school_id).in('class_id', classIds).gte('attendance_date', past14Days).limit(3000), 'recent att').then(hot => readAttendanceMerged(db, user.school_id, hot, { classIds, fromDate: past14Days, limit: 3000 })) : Promise.resolve([]),
      classIds.length ? qRows(db.from('assessments').select('*').eq('school_id', user.school_id).in('class_id', classIds).order('assessment_date', { ascending: false }).limit(100), 'assessments') : Promise.resolve([]),
      classIds.length ? qRows(db.from('assessment_scores').select('*').eq('school_id', user.school_id).limit(3000), 'scores').then(hot => readAssessmentScoresMerged(db, user.school_id, hot, { classIds, limit: 3000 })) : Promise.resolve([]),
      qRowsOptional(db.from('school_module_records').select('id,module_key,title,data,status,class_id,student_id,created_at').eq('school_id', user.school_id).neq('status', 'archived').in('module_key', ['timetable', 'homework', 'homework_submissions', 'substitutions', 'announcements', 'student_followups']).order('created_at', { ascending: false }).limit(300), 'teacher modules'),
      teacherAuthorizedSubjects(db, user)
    ]);
    const assessments = rawAssessments.filter(a => teacherAuthSubj.classSubjectPairs.has(`${a.class_id}:${a.subject_id}`));

    const classById = new Map(classes.map(c => [c.id, c]));
    const studentIds = [...new Set(profiles.map(p => p.user_id))];
    const studentUsers = await qRowsInChunks(chunk => db.from('school_users').select('id,full_name,active').eq('school_id', user.school_id).in('id', chunk).eq('active', true).limit(200), studentIds, 'student names');
    const studentMap = new Map(studentUsers.map(u => [u.id, u]));

    const studentsByClass = new Map();
    for (const p of profiles) {
      if (!studentMap.has(p.user_id)) continue;
      if (!studentsByClass.has(p.class_id)) studentsByClass.set(p.class_id, []);
      studentsByClass.get(p.class_id).push(p.user_id);
    }

    const markedByClass = new Map();
    for (const a of todayAtt) markedByClass.set(a.class_id, (markedByClass.get(a.class_id) || 0) + 1);
    const classesNeedingAttendance = classes
      .filter(c => {
        const tot = (studentsByClass.get(c.id) || []).length;
        return tot > 0 && (markedByClass.get(c.id) || 0) < tot;
      })
      .map(c => ({ classId: c.id, className: classNameOf(c), marked: markedByClass.get(c.id) || 0, total: (studentsByClass.get(c.id) || []).length }));

    const scoresByAss = new Map();
    for (const sc of scores) scoresByAss.set(sc.assessment_id, (scoresByAss.get(sc.assessment_id) || 0) + 1);
    const assessmentsAwaitingMarks = assessments
      .filter(a => (studentsByClass.get(a.class_id) || []).length > (scoresByAss.get(a.id) || 0))
      .slice(0, 10)
      .map(a => ({ id: a.id, title: assessmentTitleOf(a), classId: a.class_id, className: classNameOf(classById.get(a.class_id)), entered: scoresByAss.get(a.id) || 0, total: (studentsByClass.get(a.class_id) || []).length }));

    const todaysTimetable = modRows
      .filter(r => r.module_key === 'timetable' && classIds.includes(r.class_id) && String(r.data?.day_of_week || '').toLowerCase() === dayName.toLowerCase())
      .map(r => ({ id: r.id, classId: r.class_id, className: classNameOf(classById.get(r.class_id)), subject: r.data?.subject, room: r.data?.room, startTime: r.data?.start_time, endTime: r.data?.end_time, teacher: r.data?.teacher }))
      .sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));

    const homeworkReview = modRows
      .filter(r => r.module_key === 'homework_submissions' && classIds.includes(r.class_id) && r.data?.review_status === 'submitted')
      .slice(0, 15)
      .map(r => ({ id: r.id, title: r.title, studentId: r.student_id, studentName: studentMap.get(r.student_id)?.full_name || 'Student', className: classNameOf(classById.get(r.class_id)), submittedAt: r.data?.submitted_at || r.created_at }));

    const upcomingSubstitutions = modRows
      .filter(r => r.module_key === 'substitutions' && r.data?.substitution_date >= today)
      .slice(0, 10)
      .map(r => ({ id: r.id, className: classNameOf(classById.get(r.class_id)), subject: r.data?.subject, date: r.data?.substitution_date, period: r.data?.period_label, substitute: r.data?.substitute_teacher, absent: r.data?.absent_teacher }));

    const notices = modRows
      .filter(r => r.module_key === 'announcements' && (!r.data?.expiry_date || r.data.expiry_date >= today) && ['whole_school', 'teachers', 'staff', 'class'].includes(String(r.data?.audience || 'whole_school')))
      .slice(0, 8)
      .map(r => ({ id: r.id, title: r.title, body: safeText(r.data?.body || '', 180), date: r.created_at }));

    const absMap = new Map();
    for (const a of recentAtt) if (a.status === 'absent') absMap.set(a.student_id, (absMap.get(a.student_id) || 0) + 1);
    const studentsNeedingAttention = [];
    for (const [sid, count] of absMap.entries()) {
      if (count >= 3 && studentMap.has(sid)) {
        const p = profiles.find(x => x.user_id === sid);
        studentsNeedingAttention.push({ studentId: sid, name: studentMap.get(sid).full_name, className: classNameOf(classById.get(p?.class_id)), reason: `${count} absences in 14 days` });
      }
    }

    return {
      ok: true,
      role: 'teacher',
      date: today,
      dayName,
      todaysTimetable,
      classesNeedingAttendance,
      assessmentsAwaitingMarks,
      homeworkReview,
      studentsNeedingAttention: studentsNeedingAttention.slice(0, 12),
      upcomingSubstitutions,
      notices
    };
  }

  if (user.role === 'student' || user.role === 'parent') {
    const childIds = await linkedStudentIds(db, user);
    if (!childIds.length) {
      return { ok: true, role: user.role, date: today, dayName, children: [], notices: [], upcomingEvents: [] };
    }
    const [childUsers, childProfiles, attRows, scoreRows, feeRows, modRows] = await Promise.all([
      qRows(db.from('school_users').select('id,full_name,login_id').eq('school_id', user.school_id).in('id', childIds).limit(50), 'child users'),
      qRows(db.from('student_profiles').select('user_id,class_id,roll_no').eq('school_id', user.school_id).in('user_id', childIds).limit(50), 'child profiles'),
      qRows(db.from('attendance').select('student_id,status,attendance_date').eq('school_id', user.school_id).in('student_id', childIds).order('attendance_date', { ascending: false }).limit(1000), 'child att').then(hot => readAttendanceMerged(db, user.school_id, hot, { studentIds: childIds, limit: 1000 })),
      qRows(db.from('assessment_scores').select('*').eq('school_id', user.school_id).in('student_id', childIds).order('created_at', { ascending: false }).limit(200), 'child scores').then(hot => readAssessmentScoresMerged(db, user.school_id, hot, { studentIds: childIds, limit: 300 })).then(filterPublishedScores),
      qRowsOptional(db.from('fee_invoices').select('id,student_id,invoice_no,fee_head,amount,discount_amount,due_date,status').eq('school_id', user.school_id).in('student_id', childIds).neq('status', 'paid').neq('status', 'cancelled').limit(200), 'child fees'),
      qRowsOptional(db.from('school_module_records').select('id,module_key,title,data,status,class_id,student_id,created_at').eq('school_id', user.school_id).neq('status', 'archived').in('module_key', ['timetable', 'homework', 'homework_submissions', 'announcements', 'calendar', 'events', 'holidays']).order('created_at', { ascending: false }).limit(300), 'family modules')
    ]);
    const classIds = [...new Set(childProfiles.map(p => p.class_id).filter(Boolean))];
    const [classes, assessments] = await Promise.all([
      classIds.length ? qRows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).in('id', classIds).limit(50), 'child classes') : Promise.resolve([]),
      classIds.length ? qRows(db.from('assessments').select('*').eq('school_id', user.school_id).in('class_id', classIds).order('assessment_date', { ascending: false }).limit(100), 'child assessments') : Promise.resolve([])
    ]);
    const classById = new Map(classes.map(c => [c.id, c]));
    const assById = new Map(assessments.map(a => [a.id, a]));
    const submittedHwKeys = new Set(modRows.filter(r => r.module_key === 'homework_submissions').map(r => `${r.student_id}:${r.data?.homework_id}`));

    const children = childUsers.map(cu => {
      const prof = childProfiles.find(p => p.user_id === cu.id);
      const cid = prof?.class_id || null;
      const myAtt = attRows.filter(a => a.student_id === cu.id);
      const presentCount = myAtt.filter(a => a.status === 'present' || a.status === 'late').length;
      const attPct = myAtt.length ? Math.round((presentCount / myAtt.length) * 100) : null;
      const recentAbsent = myAtt.filter(a => a.status === 'absent' && a.attendance_date >= past14Days).length;

      const myScores = scoreRows.filter(s => s.student_id === cu.id).slice(0, 5).map(s => {
        const a = assById.get(s.assessment_id);
        return { title: assessmentTitleOf(a), marks: scoreMarksOf(s), maxMarks: assessmentMaxMarksOf(a) || null, date: a?.assessment_date || s.created_at };
      });
      const myTimetable = modRows
        .filter(r => r.module_key === 'timetable' && r.class_id === cid && String(r.data?.day_of_week || '').toLowerCase() === dayName.toLowerCase())
        .map(r => ({ subject: r.data?.subject, teacher: r.data?.teacher, room: r.data?.room, startTime: r.data?.start_time, endTime: r.data?.end_time }))
        .sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
      const myHomework = modRows
        .filter(r => r.module_key === 'homework' && r.class_id === cid && r.data?.status !== 'draft' && r.data?.status !== 'closed' && (!r.data?.due_date || r.data.due_date >= today))
        .map(r => ({ id: r.id, title: r.title, subject: r.data?.subject, dueDate: r.data?.due_date, submitted: submittedHwKeys.has(`${cu.id}:${r.id}`) }))
        .filter(h => !h.submitted);
      const upcomingExams = assessments
        .filter(a => a.class_id === cid && a.assessment_date >= today)
        .slice(0, 6)
        .map(a => ({ id: a.id, title: assessmentTitleOf(a), date: a.assessment_date, maxMarks: assessmentMaxMarksOf(a) }));
      const myFees = feeRows.filter(f => f.student_id === cu.id);
      const outstandingTotal = Math.round(myFees.reduce((sum, f) => sum + Math.max(0, Number(f.amount || 0) - Number(f.discount_amount || 0)), 0) * 100) / 100;

      return {
        studentId: cu.id,
        fullName: cu.full_name,
        loginId: cu.login_id,
        rollNo: prof?.roll_no || '',
        classId: cid,
        className: classNameOf(classById.get(cid)),
        attendancePercent: attPct,
        recentAbsences14d: recentAbsent,
        todaysTimetable: myTimetable,
        pendingHomework: myHomework.slice(0, 8),
        upcomingExams,
        latestMarks: myScores,
        outstandingFeesCount: myFees.length,
        outstandingFeesTotal: outstandingTotal
      };
    });

    const familyVisCtx = { familyClassIds: classIds, linkedStudentIds: childIds };
    const notices = modRows
      .filter(r => r.module_key === 'announcements' && canRoleViewCalendarRecord(user, r, familyVisCtx) && (!r.data?.expiry_date || r.data.expiry_date >= today))
      .slice(0, 8)
      .map(r => ({ id: r.id, title: r.title, body: safeText(r.data?.body || '', 180), date: r.created_at }));
    const upcomingEvents = modRows
      .filter(r => ((r.module_key === 'calendar' && r.data?.event_date >= today) || (r.module_key === 'events' && r.data?.start_date >= today)) && canRoleViewCalendarRecord(user, r, familyVisCtx))
      .slice(0, 8)
      .map(r => ({ id: r.id, title: r.title, date: r.data?.event_date || r.data?.start_date, type: r.data?.event_type || r.data?.category || 'event' }));

    return { ok: true, role: user.role, date: today, dayName, children, notices, upcomingEvents };
  }

  // Operational staff roles
  const modRows = await qRowsOptional(
    db.from('school_module_records').select('id,module_key,title,data,status,created_at')
      .eq('school_id', user.school_id).neq('status', 'archived')
      .in('module_key', ['announcements', 'calendar', 'leave', 'transport_incidents', 'admissions', 'expenses', 'documents'])
      .order('created_at', { ascending: false }).limit(100),
    'staff today'
  );
  const notices = modRows.filter(r => r.module_key === 'announcements' && canRoleViewCalendarRecord(user, r, {}) && (!r.data?.expiry_date || r.data.expiry_date >= today)).slice(0, 8).map(r => ({ id: r.id, title: r.title, body: safeText(r.data?.body || '', 160), date: r.created_at }));
  const events = modRows.filter(r => r.module_key === 'calendar' && canRoleViewCalendarRecord(user, r, {}) && r.data?.event_date >= today).slice(0, 8).map(r => ({ id: r.id, title: r.title, date: r.data?.event_date, type: r.data?.event_type }));
  return { ok: true, role: user.role, date: today, dayName, notices, upcomingEvents: events };
}

// ============================================================
// 2. GLOBAL SEARCH (Section 2.2)
// ============================================================
async function globalSearch(db, user, body) {
  const qRaw = textField(body.query, 'Search query', 1, 80);
  const token = safeSearchToken(qRaw, 60);
  if (!token) return { ok: true, results: [] };
  const pattern = `%${token}%`;
  const results = [];

  const isStaff = !['student', 'parent'].includes(user.role);
  const allowedClassIds = user.role === 'teacher' ? await teacherClassIds(db, user) : null;
  const linkedIds = (user.role === 'student' || user.role === 'parent') ? await linkedStudentIds(db, user) : null;

  const jobs = [];

  // Students
  if (user.role === 'principal' || isStaff) {
    jobs.push((async () => {
      const users = await qRows(
        db.from('school_users').select('id,full_name,login_id,role').eq('school_id', user.school_id).eq('role', 'student').eq('active', true)
          .or(`full_name.ilike.${pattern},login_id.ilike.${pattern}`).limit(12),
        'search students'
      );
      if (!users.length) return;
      const profs = await qRows(db.from('student_profiles').select('user_id,class_id,roll_no').eq('school_id', user.school_id).in('user_id', users.map(u => u.id)).limit(20), 'search student profiles');
      const profMap = new Map(profs.map(p => [p.user_id, p]));
      for (const u of users) {
        const p = profMap.get(u.id);
        if (allowedClassIds && (!p || !allowedClassIds.includes(p.class_id))) continue;
        results.push({ type: 'student', id: u.id, title: u.full_name, subtitle: `Student · ${u.login_id}${p?.roll_no ? ' · Roll ' + p.roll_no : ''}`, action: 'open_student_profile' });
      }
    })());
  } else if (linkedIds && linkedIds.length) {
    jobs.push((async () => {
      const users = await qRows(db.from('school_users').select('id,full_name,login_id').eq('school_id', user.school_id).in('id', linkedIds).ilike('full_name', pattern).limit(10), 'search linked children');
      for (const u of users) results.push({ type: 'student', id: u.id, title: u.full_name, subtitle: `Student · ${u.login_id}`, action: 'open_student_profile' });
    })());
  }

  // Teachers & Staff (staff roles only)
  if (isStaff) {
    jobs.push((async () => {
      const staff = await qRows(
        db.from('school_users').select('id,full_name,login_id,role').eq('school_id', user.school_id).neq('role', 'student').eq('active', true)
          .or(`full_name.ilike.${pattern},login_id.ilike.${pattern}`).limit(10),
        'search staff'
      );
      for (const s of staff) {
        if (s.role === 'parent' && !['principal', 'admissions_officer', 'accountant'].includes(user.role)) continue;
        results.push({ type: s.role === 'parent' ? 'parent' : 'staff', id: s.id, title: s.full_name, subtitle: `${s.role.replaceAll('_', ' ')} · ${s.login_id}`, href: s.role === 'parent' ? '/enterprise.html' : '/staff.html' });
      }
    })());
  }

  // Classes & Subjects
  jobs.push((async () => {
    let cq = db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).ilike('name', pattern).limit(8);
    if (allowedClassIds) {
      if (!allowedClassIds.length) return;
      cq = cq.in('id', allowedClassIds);
    }
    const cls = await qRows(cq, 'search classes');
    for (const c of cls) results.push({ type: 'class', id: c.id, title: classNameOf(c), subtitle: 'Class', href: user.role === 'teacher' ? '/teacher.html' : '/principal.html' });
  })());

  // Fee invoices
  if (['principal', 'accountant', 'student', 'parent'].includes(user.role)) {
    jobs.push((async () => {
      let fq = db.from('fee_invoices').select('id,invoice_no,fee_head,amount,status,student_id').eq('school_id', user.school_id)
        .or(`invoice_no.ilike.${pattern},fee_head.ilike.${pattern}`).limit(8);
      if (user.role === 'student') fq = fq.eq('student_id', user.id);
      else if (user.role === 'parent') {
        if (!linkedIds.length) return;
        fq = fq.in('student_id', linkedIds);
      }
      const invs = await qRows(fq, 'search fees');
      for (const i of invs) results.push({ type: 'fee', id: i.id, title: `${i.invoice_no} · ${i.fee_head}`, subtitle: `Fee · ₹${Number(i.amount).toFixed(2)} · ${i.status}`, href: '/fees.html' });
    })());
  }

  // Library books
  if (['principal', 'librarian', 'student', 'parent', 'teacher'].includes(user.role)) {
    jobs.push((async () => {
      const books = await qRows(
        db.from('library_books').select('id,title,author,isbn,available_copies,total_copies').eq('school_id', user.school_id).eq('status', 'active')
          .or(`title.ilike.${pattern},author.ilike.${pattern},isbn.ilike.${pattern}`).limit(8),
        'search books'
      );
      for (const b of books) results.push({ type: 'library', id: b.id, title: b.title, subtitle: `Book · ${b.author || 'Library'} · ${b.available_copies}/${b.total_copies} avail`, href: '/librarian.html' });
    })());
  }

  // Operational records & Notices
  jobs.push((async () => {
    const modQ = db.from('school_module_records').select('id,module_key,title,status,student_id,class_id,data').eq('school_id', user.school_id).neq('status', 'archived').ilike('title', pattern).limit(15);
    const rows = await qRowsOptional(modQ, 'search module records');
    let famClasses = [];
    if (rows.length && (user.role === 'student' || user.role === 'parent') && linkedIds && linkedIds.length) {
      const pRows = await qRowsOptional(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).in('user_id', linkedIds).limit(50), 'search fam classes');
      famClasses = [...new Set(pRows.map(p => p.class_id).filter(Boolean))];
    }
    for (const r of rows) {
      if (['gradebook_drafts', 'certificate_sequences', 'notification_preferences'].includes(r.module_key)) continue;
      if (r.module_key === 'health_incidents' && user.role !== 'principal') continue;
      if (r.module_key === 'messages' && user.role !== 'principal' && r.data?.recipient_id !== user.id) continue;
      if (['calendar', 'announcements', 'holidays', 'events'].includes(r.module_key)) {
        if (!canRoleViewCalendarRecord(user, r, { familyClassIds: famClasses, teacherClassIds: allowedClassIds || [], linkedStudentIds: linkedIds || [] })) continue;
      }
      if (user.role === 'student' || user.role === 'parent') {
        if (r.student_id && !linkedIds.includes(r.student_id)) continue;
        if (!['announcements', 'homework', 'calendar', 'holidays', 'resources', 'certificates', 'documents', 'report_cards', 'transport'].includes(r.module_key)) continue;
      }
      if (user.role === 'teacher' && r.class_id && !allowedClassIds.includes(r.class_id)) continue;
      results.push({ type: r.module_key, id: r.id, title: r.title, subtitle: `${r.module_key.replaceAll('_', ' ')} · ${r.status}`, href: `/enterprise.html?module=${encodeURIComponent(r.module_key)}` });
    }
  })());

  await Promise.all(jobs.map(p => p.catch(err => console.error('[ArixSchool v2] globalSearch category failed:', err && err.message ? err.message : err))));
  return { ok: true, results: results.slice(0, 30) };
}

// ============================================================
// 3. UNIFIED STUDENT 360 PROFILE (Section 2.4)
// ============================================================
async function studentProfile360(db, user, body) {
  requireUser(user, ['principal', 'teacher', 'student', 'parent', 'accountant', 'librarian', 'transport_manager', 'admissions_officer']);
  const studentId = textField(body.studentId, 'Student ID', 36, 36);
  if (!validUuid(studentId)) fail(400, 'Valid student ID is required.');

  // Strict server-side authorization
  if (user.role === 'student' && studentId !== user.id) fail(403, 'You can only view your own profile.');
  if (user.role === 'parent') {
    const linked = await linkedStudentIds(db, user);
    if (!linked.includes(studentId)) fail(403, 'This student is not linked to your family account.');
  }
  const student = await qOne(db.from('school_users').select('id,full_name,login_id,active,created_at').eq('id', studentId).eq('school_id', user.school_id).eq('role', 'student').maybeSingle(), 'student user');
  if (!student) fail(404, 'Student not found.');
  const profile = await qOne(db.from('student_profiles').select('*').eq('school_id', user.school_id).eq('user_id', studentId).maybeSingle(), 'student profile');
  if (user.role === 'teacher') {
    const allowed = await teacherClassIds(db, user);
    if (!profile || !allowed.includes(profile.class_id)) fail(403, 'This student is outside your assigned classes.');
  }

  const isFamily = user.role === 'student' || user.role === 'parent';
  const canSeeAcademics = ['principal', 'teacher', 'student', 'parent'].includes(user.role);
  const canSeeContacts = ['principal', 'teacher', 'student', 'parent', 'admissions_officer', 'transport_manager'].includes(user.role);
  const canSeeFees = ['principal', 'accountant', 'student', 'parent'].includes(user.role);
  const canSeeLibrary = ['principal', 'librarian', 'student', 'parent', 'teacher'].includes(user.role);
  const canSeeDocs = ['principal', 'admissions_officer', 'student', 'parent'].includes(user.role);
  const canSeeTransport = ['principal', 'teacher', 'student', 'parent', 'transport_manager'].includes(user.role);

  const [cls, parentLinks, attRows, scores, remarks, fees, loans, modRows] = await Promise.all([
    profile?.class_id ? qOne(db.from('school_classes').select('id,name,section').eq('id', profile.class_id).eq('school_id', user.school_id).maybeSingle(), 'student class') : Promise.resolve(null),
    canSeeContacts ? qRows(db.from('parent_student_links').select('parent_id').eq('school_id', user.school_id).eq('student_id', studentId).limit(10), 'parent links') : Promise.resolve([]),
    canSeeAcademics ? qRows(db.from('attendance').select('attendance_date,status,remarks').eq('school_id', user.school_id).eq('student_id', studentId).order('attendance_date', { ascending: false }).limit(90), 'student att').then(hot => readAttendanceMerged(db, user.school_id, hot, { studentId, limit: 180 })) : Promise.resolve([]),
    canSeeAcademics ? qRows(db.from('assessment_scores').select('*').eq('school_id', user.school_id).eq('student_id', studentId).order('created_at', { ascending: false }).limit(60), 'student scores').then(hot => readAssessmentScoresMerged(db, user.school_id, hot, { studentId, limit: 120 })).then(rows => isFamily ? filterPublishedScores(rows) : rows) : Promise.resolve([]),
    canSeeAcademics ? qRowsOptional(db.from('student_remarks').select('*').eq('school_id', user.school_id).eq('student_id', studentId).order('created_at', { ascending: false }).limit(30), 'student remarks').then(hot => readStudentRemarksMerged(db, user.school_id, hot, { studentId, classId: profile?.class_id || null, limit: 50 })) : Promise.resolve([]),
    canSeeFees
      ? qRowsOptional(db.from('fee_invoices').select('id,invoice_no,fee_head,academic_year,amount,discount_amount,due_date,status').eq('school_id', user.school_id).eq('student_id', studentId).order('created_at', { ascending: false }).limit(40), 'student fees')
      : Promise.resolve([]),
    canSeeLibrary
      ? qRowsOptional(db.from('library_loans').select('id,book_id,issued_at,due_date,returned_at').eq('school_id', user.school_id).eq('student_id', studentId).order('issued_at', { ascending: false }).limit(30), 'student loans').then(hot => readLibraryLoansMerged(db, user.school_id, hot, { studentId, limit: 40 }))
      : Promise.resolve([]),
    qRowsOptional(db.from('school_module_records').select('id,module_key,title,data,status,student_id,class_id,created_at').eq('school_id', user.school_id).neq('status', 'archived')
      .or(profile?.class_id ? `student_id.eq.${studentId},and(module_key.eq.homework,class_id.eq.${profile.class_id})` : `student_id.eq.${studentId}`)
      .order('created_at', { ascending: false }).limit(120), 'student modules')
  ]);

  const parentIds = parentLinks.map(l => l.parent_id);
  const assessmentIds = [...new Set(scores.map(s => s.assessment_id))];
  const bookIds = [...new Set(loans.map(l => l.book_id))];
  const [parents, assessments, books, payments] = await Promise.all([
    parentIds.length ? qRows(db.from('school_users').select('id,full_name,login_id,email').eq('school_id', user.school_id).in('id', parentIds).limit(10), 'parent users') : Promise.resolve([]),
    assessmentIds.length ? qRows(db.from('assessments').select('*').eq('school_id', user.school_id).in('id', assessmentIds).limit(100), 'assessments') : Promise.resolve([]),
    bookIds.length ? qRowsOptional(db.from('library_books').select('id,title,author').eq('school_id', user.school_id).in('id', bookIds).limit(50), 'books') : Promise.resolve([]),
    fees.length ? qRowsOptional(db.from('fee_payments').select('id,invoice_id,amount,method,reference,status,recorded_at,confirmed_at').eq('school_id', user.school_id).in('invoice_id', fees.map(f => f.id)).limit(100), 'fee payments') : Promise.resolve([])
  ]);

  const assMap = new Map(assessments.map(a => [a.id, a]));
  const bookMap = new Map(books.map(b => [b.id, b]));
  const presentDays = attRows.filter(a => a.status === 'present' || a.status === 'late').length;

  const filterMod = (key) => modRows.filter(r => {
    if (r.module_key !== key) return false;
    if (key === 'health_incidents' && user.role !== 'principal') return false;
    if (isFamily && key === 'certificates' && r.data?.status !== 'issued') return false;
    if (isFamily && key === 'homework' && (r.data?.status === 'draft' || r.data?.status === 'archived')) return false;
    return true;
  }).map(r => {
    if (!isFamily) return r;
    const clean = { ...(r.data || {}) };
    if (key === 'documents') delete clean.notes;
    return { id: r.id, title: r.title, status: r.status, data: clean, created_at: r.created_at };
  });

  return {
    ok: true,
    student: {
      id: student.id,
      fullName: student.full_name,
      loginId: student.login_id,
      active: student.active,
      classId: profile?.class_id || null,
      className: classNameOf(cls),
      rollNo: profile?.roll_no || '',
      house: profile?.house || '',
      dateOfBirth: canSeeContacts ? (profile?.date_of_birth || '') : '',
      mobile: canSeeContacts ? (profile?.mobile || '') : '',
      address: canSeeContacts ? (profile?.address || '') : ''
    },
    parents,
    attendance: {
      total: attRows.length,
      present: presentDays,
      absent: attRows.filter(a => a.status === 'absent').length,
      late: attRows.filter(a => a.status === 'late').length,
      excused: attRows.filter(a => a.status === 'excused').length,
      percent: attRows.length ? Math.round((presentDays / attRows.length) * 100) : null,
      recent: attRows.slice(0, 30)
    },
    results: scores.filter(s => {
      if (user.role !== 'teacher') return true;
      const a = assMap.get(s.assessment_id);
      return Boolean(a);
    }).map(s => {
      const a = assMap.get(s.assessment_id);
      const maxM = assessmentMaxMarksOf(a);
      const marks = scoreMarksOf(s) ?? 0;
      return { assessmentId: s.assessment_id, title: assessmentTitleOf(a), date: a?.assessment_date || s.created_at, marks, maxMarks: maxM, percent: maxM ? Math.round((marks / maxM) * 100) : null };
    }),
    remarks: remarks.map(r => ({ ...r, remark_text: r.note || r.remark_text || '' })),
    homework: filterMod('homework'),
    homeworkSubmissions: filterMod('homework_submissions'),
    fees: fees.map(f => ({
      ...f,
      paid: payments.filter(p => p.invoice_id === f.id && p.status === 'confirmed').reduce((n, p) => n + Number(p.amount), 0)
    })),
    payments,
    library: loans.map(l => ({ ...l, book: bookMap.get(l.book_id) || null })),
    transport: canSeeTransport ? filterMod('transport') : [],
    certificates: canSeeDocs ? filterMod('certificates') : [],
    documents: canSeeDocs ? filterMod('documents') : [],
    followups: ['principal', 'teacher'].includes(user.role) ? filterMod('student_followups') : [],
    incidents: user.role === 'principal' ? filterMod('health_incidents') : []
  };
}

// ============================================================
// 4. CENTRAL APPROVALS PANEL (Section 7.4)
// ============================================================
async function approvalsQueue(db, user) {
  requireUser(user, ['principal', 'hr_manager', 'accountant', 'admissions_officer']);
  const allowedModules = user.role === 'principal'
    ? ['leave', 'expenses', 'parent_requests', 'report_cards', 'inventory', 'admissions']
    : user.role === 'hr_manager' ? ['leave', 'parent_requests']
    : user.role === 'accountant' ? ['expenses']
    : ['admissions', 'parent_requests'];

  const rows = await qRows(
    db.from('school_module_records').select('id,module_key,title,data,status,student_id,created_by,version,created_at')
      .eq('school_id', user.school_id).neq('status', 'archived').in('module_key', allowedModules)
      .order('created_at', { ascending: false }).limit(250),
    'approvals queue'
  );
  const creatorIds = [...new Set(rows.map(r => r.created_by).filter(Boolean))];
  const users = creatorIds.length ? await qRows(db.from('school_users').select('id,full_name,role').eq('school_id', user.school_id).in('id', creatorIds).limit(200), 'approval requesters') : [];
  const uMap = new Map(users.map(u => [u.id, u]));

  const items = [];
  for (const r of rows) {
    const d = r.data || {};
    let pending = false;
    let summary = '';
    if (r.module_key === 'leave' && (d.status === 'submitted' || r.status === 'submitted')) {
      pending = true;
      summary = `${d.leave_type || 'Leave'} · ${d.start_date || ''} to ${d.end_date || ''} · ${safeText(d.reason || '', 120)}`;
    } else if (r.module_key === 'expenses' && d.approval_status === 'pending') {
      pending = true;
      summary = `₹${Number(d.amount || 0).toFixed(2)} · ${d.category || ''} · Payee: ${d.payee || ''}`;
    } else if (r.module_key === 'parent_requests' && (!d.approval_status || d.approval_status === 'pending')) {
      pending = true;
      summary = `${(d.request_type || '').replaceAll('_', ' ')} · ${safeText(d.details || '', 140)}`;
    } else if (r.module_key === 'report_cards' && d.status === 'moderation') {
      pending = true;
      summary = `${d.academic_year || ''} · ${d.term || ''} · Grade: ${d.grade || '—'}`;
    } else if (r.module_key === 'inventory' && d.approval_status === 'pending') {
      pending = true;
      summary = `${d.category || ''} · Qty ${d.quantity ?? ''} · Supplier: ${d.supplier || '—'}`;
    } else if (r.module_key === 'admissions' && ['submitted', 'under_review'].includes(d.status)) {
      pending = true;
      summary = `${d.applicant_name || r.title} · Applying for ${d.grade_applying || ''} (${d.academic_year || ''})`;
    }
    if (pending) {
      const reqUser = uMap.get(r.created_by);
      items.push({
        id: r.id,
        module: r.module_key,
        title: r.title,
        version: r.version,
        requesterName: reqUser?.full_name || 'School member',
        requesterRole: reqUser?.role || '',
        createdAt: r.created_at,
        summary,
        data: d
      });
    }
  }
  return { ok: true, items };
}

async function approvalDecide(db, user, body) {
  requireUser(user, ['principal', 'hr_manager', 'accountant', 'admissions_officer']);
  const id = textField(body.id, 'Record ID', 36, 36);
  if (!validUuid(id)) fail(400, 'Invalid record ID.');
  const decision = textField(body.decision, 'Decision', 4, 20);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Decision must be approve or reject.');
  const comment = body.comment ? textField(body.comment, 'Reviewer comment', 0, 1000) : '';

  const row = await qOne(db.from('school_module_records').select('*').eq('id', id).eq('school_id', user.school_id).maybeSingle(), 'approval record');
  if (!row) fail(404, 'Approval item not found.');

  // Strict module-role check
  if (user.role === 'hr_manager' && !['leave', 'parent_requests'].includes(row.module_key)) fail(403, 'Not authorised for this approval type.');
  if (user.role === 'accountant' && row.module_key !== 'expenses') fail(403, 'Not authorised for this approval type.');
  if (user.role === 'admissions_officer' && !['admissions', 'parent_requests'].includes(row.module_key)) fail(403, 'Not authorised for this approval type.');

  const data = { ...(row.data || {}) };
  let newStatus = row.status;
  if (row.module_key === 'leave') {
    data.status = decision === 'approve' ? 'approved' : 'rejected';
    if (comment) data.reviewer_note = comment;
    newStatus = data.status;
  } else if (row.module_key === 'expenses' || row.module_key === 'inventory') {
    data.approval_status = decision === 'approve' ? 'approved' : 'rejected';
    if (comment) data.notes = [data.notes, `Decision (${user.full_name}): ${comment}`].filter(Boolean).join('\n').slice(0, 2000);
    newStatus = data.approval_status;
  } else if (row.module_key === 'parent_requests') {
    data.approval_status = decision === 'approve' ? 'approved' : 'rejected';
    if (comment) data.reviewer_note = comment;
    newStatus = data.approval_status;
  } else if (row.module_key === 'report_cards') {
    data.status = decision === 'approve' ? 'published' : 'draft';
    newStatus = data.status;
  } else if (row.module_key === 'admissions') {
    data.status = decision === 'approve' ? 'accepted' : 'rejected';
    if (comment) data.notes = [data.notes, `Review: ${comment}`].filter(Boolean).join('\n').slice(0, 2000);
    newStatus = data.status;
  } else {
    fail(400, 'This record type does not support direct approval.');
  }

  const { data: updated, error } = await db.from('school_module_records').update({
    data, status: newStatus, updated_by: user.id, updated_at: new Date().toISOString(), version: row.version + 1
  }).eq('id', id).eq('school_id', user.school_id).eq('version', row.version).select('id,status,version').maybeSingle();
  if (error) throw new Error('Approval decision failed');
  if (!updated) fail(409, 'This item was already decided by someone else. Refresh the queue.');

  await audit(db, user, `approval_${decision}`, row.module_key, id, { newStatus, comment: Boolean(comment) });

  // Notify requester via preference-enforcing dispatcher
  let notifReport = null;
  if (row.created_by && row.created_by !== user.id) {
    notifReport = await insertBatchDetailed(db, [{
      school_id: user.school_id,
      user_id: row.created_by,
      title: `${decision === 'approve' ? 'Approved' : 'Rejected'}: ${safeText(row.title, 90)}`,
      body: comment ? `${user.full_name} ${decision}d your request. Note: ${safeText(comment, 200)}` : `${user.full_name} ${decision}d your request.`,
      status: row.module_key === 'leave' ? 'leave' : 'approval',
      attendance_date: todayIso(),
      is_read: false
    }]);
    if (!notifReport.ok) {
      await audit(db, user, 'notification_delivery_failed', row.module_key, id, { errors: notifReport.errors }).catch(() => {});
    }
  }

  return { ok: true, id, status: newStatus, version: updated.version, ...(notifReport ? { notifications: notifReport } : {}) };
}

// ============================================================
// 5. ADMISSIONS-TO-ENROLMENT WORKFLOW (Section 7.2)
// ============================================================
async function enrollApplicant(db, user, body) {
  requireUser(user, ['principal', 'admissions_officer']);
  await rateLimit(`enroll:${user.id}`, 30, 3600);
  const admissionId = textField(body.admissionId, 'Admission ID', 36, 36);
  const classId = textField(body.classId, 'Class ID', 36, 36);
  if (!validUuid(admissionId) || !validUuid(classId)) fail(400, 'Valid admission and class are required.');
  const rollNo = body.rollNo ? textField(body.rollNo, 'Roll number', 1, 40) : '';
  const createParent = Boolean(body.createParent);

  const [adm, cls] = await Promise.all([
    qOne(db.from('school_module_records').select('*').eq('id', admissionId).eq('school_id', user.school_id).eq('module_key', 'admissions').maybeSingle(), 'admission record'),
    qOne(db.from('school_classes').select('id,name,section').eq('id', classId).eq('school_id', user.school_id).maybeSingle(), 'target class')
  ]);
  if (!adm) fail(404, 'Admission record not found.');
  if (!cls) fail(404, 'Selected class not found.');
  if (adm.status === 'enrolled' || adm.data?.status === 'enrolled' || adm.data?.enrolled_student_id) {
    fail(409, 'This applicant has already been enrolled.');
  }
  if (adm.status === 'enrolling') {
    fail(409, 'Enrolment for this applicant is already in progress.');
  }

  // Prevent duplicate roll number in target class
  if (rollNo) {
    const dupRoll = await qRows(
      db.from('student_profiles').select('user_id').eq('school_id', user.school_id).eq('class_id', classId).eq('roll_no', rollNo).limit(1),
      'roll uniqueness check'
    );
    if (dupRoll.length) fail(409, `Roll number "${rollNo}" is already assigned in ${classNameOf(cls)}.`);
  }

  const applicantName = textField(adm.data?.applicant_name || adm.title, 'Applicant name', 1, 120);
  const studentLoginId = randomId('ARX-STU-', 6);
  const studentPassword = randomPassword(18);
  const sh = await hashPassword(studentPassword);

  const willCreateParent = Boolean(createParent && adm.data?.parent_name);
  let parentLoginId = null;
  let parentPassword = null;
  let ph = null;
  const parentEmail = adm.data?.email ? String(adm.data.email).trim().toLowerCase() : null;
  if (willCreateParent) {
    parentLoginId = randomId('ARX-PAR-', 6);
    parentPassword = randomPassword(20);
    ph = await hashPassword(parentPassword);
    if (parentEmail) {
      const dupEmail = await qRows(
        db.from('school_users').select('id').eq('school_id', user.school_id).eq('email', parentEmail).limit(1),
        'parent email duplicate check'
      );
      if (dupEmail.length) fail(409, `Parent email "${parentEmail}" is already associated with an existing account.`);
    }
  }

  // 1. Prefer atomic transactional Postgres RPC when provisioned
  if (typeof db.rpc === 'function') {
    const { data: rpcRes, error: rpcErr } = await db.rpc('enroll_applicant_atomic', {
      p_school_id: user.school_id,
      p_actor_id: user.id,
      p_admission_id: admissionId,
      p_expected_version: adm.version,
      p_class_id: classId,
      p_roll_no: rollNo || null,
      p_student_login_id: studentLoginId,
      p_student_full_name: applicantName,
      p_student_salt: sh.password_salt,
      p_student_hash: sh.password_hash,
      p_student_mobile: adm.data?.phone || null,
      p_create_parent: willCreateParent,
      p_parent_login_id: parentLoginId,
      p_parent_full_name: willCreateParent ? adm.data.parent_name : null,
      p_parent_email: willCreateParent ? parentEmail : null,
      p_parent_salt: ph ? ph.password_salt : null,
      p_parent_hash: ph ? ph.password_hash : null
    });
    if (!rpcErr && rpcRes?.ok) {
      const parentCredentials = willCreateParent
        ? { fullName: adm.data.parent_name, loginId: parentLoginId, password: parentPassword, email: parentEmail }
        : null;
      await audit(db, user, 'applicant_enrolled', 'student', rpcRes.student_id, { admissionId, classId, parentCreated: Boolean(parentCredentials), transactional: true });
      return {
        ok: true,
        student: { id: rpcRes.student_id, fullName: applicantName, loginId: studentLoginId, password: studentPassword, className: classNameOf(cls), rollNo },
        parent: parentCredentials
      };
    }
    if (rpcErr && !isMissingRpcError(rpcErr)) {
      if (rpcErr.code === '23505') fail(409, 'Duplicate student, roll number, or parent account detected. No records were created.');
      throw new Error('Transactional applicant enrolment failed.');
    }
    if (rpcRes && rpcRes.ok === false) {
      if (rpcRes.error === 'already_enrolled' || rpcRes.error === 'version_conflict') fail(409, 'This applicant has already been enrolled or was modified concurrently.');
      if (rpcRes.error === 'duplicate_roll') fail(409, `Roll number "${rollNo}" is already used in this class.`);
      fail(400, 'Applicant enrolment could not be completed safely.');
    }
  }

  // 2. Guarded compensating-transaction fallback (optimistic lock claim + full rollback on any error)
  const { data: claimed, error: claimErr } = await db.from('school_module_records').update({
    status: 'enrolling',
    updated_by: user.id,
    updated_at: new Date().toISOString(),
    version: adm.version + 1
  }).eq('id', admissionId).eq('school_id', user.school_id).eq('version', adm.version).neq('status', 'enrolled').select('id,version').maybeSingle();
  if (claimErr) throw new Error('Could not lock admission record for enrolment.');
  if (!claimed) fail(409, 'This applicant has already been enrolled or is currently being processed.');

  let createdStudentId = null;
  let createdParentId = null;

  async function rollbackAll() {
    try {
      if (createdParentId && createdStudentId) {
        await db.from('parent_student_links').delete().eq('school_id', user.school_id).eq('parent_id', createdParentId).eq('student_id', createdStudentId);
      }
      if (createdParentId) {
        await db.from('school_users').delete().eq('school_id', user.school_id).eq('id', createdParentId);
      }
      if (createdStudentId) {
        await db.from('student_profiles').delete().eq('school_id', user.school_id).eq('user_id', createdStudentId);
        await db.from('school_users').delete().eq('school_id', user.school_id).eq('id', createdStudentId);
      }
      await db.from('school_module_records').update({
        status: adm.status,
        data: adm.data,
        updated_by: user.id,
        updated_at: new Date().toISOString(),
        version: claimed.version + 1
      }).eq('id', admissionId).eq('school_id', user.school_id);
    } catch (rbErr) {
      console.error('[ArixSchool v2] enrollApplicant rollback error:', rbErr?.message || rbErr);
    }
  }

  try {
    const { data: stuUser, error: stuErr } = await db.from('school_users').insert({
      school_id: user.school_id, role: 'student', login_id: studentLoginId,
      full_name: applicantName, password_salt: sh.password_salt, password_hash: sh.password_hash, active: true
    }).select('id,login_id,full_name').single();
    if (stuErr || !stuUser) throw new Error(stuErr?.code === '23505' ? 'Student login conflict.' : 'Student account creation failed.');
    createdStudentId = stuUser.id;

    const { error: profErr } = await db.from('student_profiles').insert({
      school_id: user.school_id, user_id: createdStudentId, class_id: classId,
      roll_no: rollNo || null, mobile: adm.data?.phone || null
    });
    if (profErr) throw new Error(profErr.code === '23505' ? 'Roll number already exists in this class.' : 'Student profile creation failed.');

    let parentCredentials = null;
    if (willCreateParent) {
      const { data: parUser, error: parUserErr } = await db.from('school_users').insert({
        school_id: user.school_id, role: 'parent', login_id: parentLoginId, email: parentEmail,
        full_name: adm.data.parent_name, password_salt: ph.password_salt, password_hash: ph.password_hash, active: true
      }).select('id').single();
      if (parUserErr || !parUser) {
        throw new Error(parUserErr?.code === '23505' ? 'Parent email or login ID already exists.' : 'Parent account creation failed.');
      }
      createdParentId = parUser.id;

      const { error: linkErr } = await db.from('parent_student_links').insert({
        school_id: user.school_id, parent_id: createdParentId, student_id: createdStudentId
      });
      if (linkErr) throw new Error('Parent-student link creation failed.');
      parentCredentials = { fullName: adm.data.parent_name, loginId: parentLoginId, password: parentPassword, email: parentEmail };
    }

    const updatedData = { ...(adm.data || {}), status: 'enrolled', enrolled_student_id: createdStudentId };
    const { data: finalized, error: updErr } = await db.from('school_module_records').update({
      data: updatedData, status: 'enrolled', student_id: createdStudentId, class_id: classId,
      updated_by: user.id, updated_at: new Date().toISOString(), version: claimed.version + 1
    }).eq('id', admissionId).eq('school_id', user.school_id).eq('version', claimed.version).select('id').maybeSingle();
    if (updErr || !finalized) throw new Error('Failed to finalize admission enrolment record.');

    await audit(db, user, 'applicant_enrolled', 'student', createdStudentId, { admissionId, classId, parentCreated: Boolean(parentCredentials) });

    return {
      ok: true,
      student: { id: createdStudentId, fullName: stuUser.full_name, loginId: studentLoginId, password: studentPassword, className: classNameOf(cls), rollNo },
      parent: parentCredentials
    };
  } catch (err) {
    await rollbackAll();
    if (err.status) throw err;
    fail(err.message?.includes('already exists') || err.message?.includes('conflict') ? 409 : 500, err.message || 'Applicant enrolment failed. All changes were rolled back.');
  }
}

// ============================================================
// 6. SCHOOL SETUP WIZARD STATUS (Section 7.1)
// ============================================================
async function setupWizardStatus(db, user) {
  requireUser(user, ['principal']);
  const [school, modRows, classes, subjects, teachers, teacherAllocs, students, parentLinks, feeTemplates, feeInvoices] = await Promise.all([
    qOne(db.from('schools').select('id,name,school_code').eq('id', user.school_id).maybeSingle(), 'school'),
    qRowsOptional(db.from('school_module_records').select('module_key,status').eq('school_id', user.school_id).neq('status', 'archived').in('module_key', ['academic_years', 'terms', 'fee_templates']).limit(100), 'setup modules'),
    qRows(db.from('school_classes').select('id').eq('school_id', user.school_id).limit(500), 'classes'),
    qRows(db.from('school_subjects').select('id').eq('school_id', user.school_id).limit(500), 'subjects'),
    qRows(db.from('school_users').select('id').eq('school_id', user.school_id).eq('role', 'teacher').eq('active', true).limit(500), 'teachers'),
    qRows(db.from('teacher_class_assignments').select('id').eq('school_id', user.school_id).limit(500), 'teacher allocs'),
    qRows(db.from('school_users').select('id').eq('school_id', user.school_id).eq('role', 'student').eq('active', true).limit(500), 'students'),
    qRowsOptional(db.from('parent_student_links').select('id').eq('school_id', user.school_id).limit(500), 'parent links'),
    qRowsOptional(db.from('school_module_records').select('id').eq('school_id', user.school_id).eq('module_key', 'fee_templates').neq('status', 'archived').limit(50), 'fee templates'),
    qRowsOptional(db.from('fee_invoices').select('id').eq('school_id', user.school_id).limit(50), 'fee invoices')
  ]);

  const hasYear = modRows.some(r => r.module_key === 'academic_years');
  const hasTerms = modRows.some(r => r.module_key === 'terms');
  const steps = [
    { key: 'school_info', title: 'School information', done: Boolean(school?.name), detail: school ? `${school.name} (${school.school_code})` : 'Configure school details', href: '/principal.html' },
    { key: 'academic_year', title: 'Academic year', done: hasYear, detail: hasYear ? 'Active academic year configured' : 'Create your current academic year', href: '/enterprise.html?module=academic_years' },
    { key: 'terms', title: 'Terms & semesters', done: hasTerms, detail: hasTerms ? 'Terms configured' : 'Add terms or semesters for report cards', href: '/enterprise.html?module=terms' },
    { key: 'classes', title: 'Classes & sections', done: classes.length > 0, detail: `${classes.length} class(es) created`, href: '/principal.html' },
    { key: 'subjects', title: 'Subjects', done: subjects.length > 0, detail: `${subjects.length} subject(s) configured`, href: '/principal.html' },
    { key: 'teachers', title: 'Teacher accounts', done: teachers.length > 0, detail: `${teachers.length} active teacher(s)`, href: '/principal.html' },
    { key: 'allocations', title: 'Teacher allocations', done: teacherAllocs.length > 0, detail: `${teacherAllocs.length} class allocation(s)`, href: '/principal.html' },
    { key: 'students', title: 'Student import / roster', done: students.length > 0, detail: `${students.length} active student(s)`, action: 'open_import_centre' },
    { key: 'parents', title: 'Parent account linking', done: parentLinks.length > 0, detail: `${parentLinks.length} parent-child link(s)`, href: '/enterprise.html#account-management' },
    { key: 'fees', title: 'Fee configuration', done: feeTemplates.length > 0 || feeInvoices.length > 0, detail: feeTemplates.length ? `${feeTemplates.length} fee template(s)` : feeInvoices.length ? `${feeInvoices.length} invoice(s)` : 'Set up fee templates or invoices', href: '/fees.html' }
  ];
  const completed = steps.filter(s => s.done).length;
  return { ok: true, completed, total: steps.length, percent: Math.round((completed / steps.length) * 100), steps };
}

// ============================================================
// 7. ACADEMIC YEAR ROLLOVER ASSISTANT (Section 7.3)
// ============================================================
async function rolloverPreview(db, user, body) {
  requireUser(user, ['principal']);
  const fromClassId = textField(body.fromClassId, 'Source class', 36, 36);
  if (!validUuid(fromClassId)) fail(400, 'Choose a valid source class.');

  const [profiles, attRows, scores, assessments] = await Promise.all([
    qRows(db.from('student_profiles').select('user_id,roll_no').eq('school_id', user.school_id).eq('class_id', fromClassId).limit(300), 'rollover profiles'),
    qRows(db.from('attendance').select('student_id,status').eq('school_id', user.school_id).eq('class_id', fromClassId).limit(5000), 'rollover att').then(hot => readAttendanceMerged(db, user.school_id, hot, { classId: fromClassId, limit: 5000 })),
    qRows(db.from('assessment_scores').select('*').eq('school_id', user.school_id).limit(5000), 'rollover scores').then(hot => readAssessmentScoresMerged(db, user.school_id, hot, { classId: fromClassId, limit: 5000 })),
    qRows(db.from('assessments').select('*').eq('school_id', user.school_id).eq('class_id', fromClassId).limit(200), 'rollover assessments')
  ]);
  const ids = profiles.map(p => p.user_id);
  const users = await qRowsInChunks(chunk => db.from('school_users').select('id,full_name,login_id,active').eq('school_id', user.school_id).in('id', chunk).eq('active', true).limit(200), ids, 'rollover users');
  const uMap = new Map(users.map(u => [u.id, u]));
  const assMap = new Map(assessments.map(a => [a.id, assessmentMaxMarksOf(a)]));

  const students = [];
  for (const p of profiles) {
    const u = uMap.get(p.user_id);
    if (!u) continue;
    const myAtt = attRows.filter(a => a.student_id === u.id);
    const attPct = myAtt.length ? Math.round((myAtt.filter(a => a.status === 'present' || a.status === 'late').length / myAtt.length) * 100) : null;
    const myScores = scores.filter(s => s.student_id === u.id && assMap.has(s.assessment_id) && (assMap.get(s.assessment_id) || 0) > 0 && scoreMarksOf(s) !== null);
    let avgPct = null;
    if (myScores.length) {
      const sum = myScores.reduce((acc, s) => acc + ((scoreMarksOf(s) / (assMap.get(s.assessment_id) || 1)) * 100), 0);
      avgPct = Math.round(sum / myScores.length);
    }
    const needsReview = (attPct !== null && attPct < 70) || (avgPct !== null && avgPct < 40);
    students.push({
      studentId: u.id, fullName: u.full_name, loginId: u.login_id, rollNo: p.roll_no || '',
      attendancePercent: attPct, avgPercent: avgPct,
      recommendation: needsReview ? 'manual_review' : 'eligible'
    });
  }
  return { ok: true, students, eligibleCount: students.filter(s => s.recommendation === 'eligible').length, reviewCount: students.filter(s => s.recommendation === 'manual_review').length };
}

async function rolloverExecute(db, user, body) {
  requireUser(user, ['principal']);
  await rateLimit(`rollover:${user.id}`, 10, 3600);
  const fromClassId = textField(body.fromClassId, 'Source class', 36, 36);
  const mode = textField(body.mode || 'promote', 'Rollover mode', 5, 20); // promote | graduate
  if (!validUuid(fromClassId)) fail(400, 'Invalid source class.');
  if (!['promote', 'graduate'].includes(mode)) fail(400, 'Unsupported rollover mode.');
  const studentIds = Array.isArray(body.studentIds) ? [...new Set(body.studentIds)].filter(validUuid) : [];
  if (!studentIds.length || studentIds.length > 300) fail(400, 'Select between 1 and 300 students.');

  let toClassId = null;
  if (mode === 'promote') {
    toClassId = textField(body.toClassId, 'Target class', 36, 36);
    if (!validUuid(toClassId) || toClassId === fromClassId) fail(400, 'Choose a different target class for promotion.');
    const targetCls = await qOne(db.from('school_classes').select('id,name,section').eq('id', toClassId).eq('school_id', user.school_id).maybeSingle(), 'target class');
    if (!targetCls) fail(404, 'Target class not found.');
  }

  // Verify every selected student is active and currently belongs to fromClassId
  const [validProfiles, activeUsers] = await Promise.all([
    qRows(db.from('student_profiles').select('user_id').eq('school_id', user.school_id).eq('class_id', fromClassId).in('user_id', studentIds).limit(300), 'rollover valid profiles'),
    qRows(db.from('school_users').select('id,full_name').eq('school_id', user.school_id).eq('role', 'student').eq('active', true).in('id', studentIds).limit(300), 'rollover active users')
  ]);
  const activeSet = new Set(activeUsers.map(u => u.id));
  const validSet = new Set(validProfiles.map(p => p.user_id).filter(id => activeSet.has(id)));
  if (validSet.size !== studentIds.length) {
    fail(409, 'One or more selected students are no longer active in the source class. Refresh the rollover preview.');
  }

  const gradYear = mode === 'graduate' ? textField(body.graduationYear || String(new Date().getFullYear()), 'Graduation year', 4, 4) : null;
  const nextAcademicYear = body.nextAcademicYear ? textField(body.nextAcademicYear, 'Next academic year', 2, 30) : null;
  const copyTimetable = Boolean(body.copyTimetable && toClassId);

  // 1. Prefer atomic transactional Postgres RPC when provisioned
  if (typeof db.rpc === 'function') {
    const { data: rpcRes, error: rpcErr } = await db.rpc('rollover_execute_atomic', {
      p_school_id: user.school_id,
      p_actor_id: user.id,
      p_from_class_id: fromClassId,
      p_to_class_id: toClassId,
      p_mode: mode,
      p_student_ids: studentIds,
      p_graduation_year: gradYear,
      p_next_academic_year: nextAcademicYear,
      p_copy_timetable: copyTimetable
    });
    if (!rpcErr && rpcRes?.ok) {
      if (mode === 'graduate') await Promise.all(studentIds.map(sid => invalidateUserSessions(sid)));
      await audit(db, user, 'academic_year_rollover', 'class', fromClassId, { mode, toClassId, count: studentIds.length, newYearCreated: nextAcademicYear, transactional: true });
      return { ok: true, count: studentIds.length, mode, newYearCreated: nextAcademicYear };
    }
    if (rpcErr && !isMissingRpcError(rpcErr)) {
      throw new Error('Transactional academic year rollover failed. No changes were committed.');
    }
    if (rpcRes && rpcRes.ok === false) {
      fail(409, rpcRes.message || 'Academic year rollover could not be completed safely.');
    }
  }

  // 2. Compensating-transaction fallback with strict error checks on EVERY operation
  let promoted = false;
  let deactivated = false;
  const createdModuleRecordIds = [];

  async function rollbackRollover() {
    try {
      if (createdModuleRecordIds.length) {
        await db.from('school_module_records').delete().eq('school_id', user.school_id).in('id', createdModuleRecordIds);
      }
      if (deactivated) {
        await db.from('school_users').update({ active: true }).eq('school_id', user.school_id).eq('role', 'student').in('id', studentIds);
      }
      if (promoted && toClassId) {
        await db.from('student_profiles').update({ class_id: fromClassId }).eq('school_id', user.school_id).eq('class_id', toClassId).in('user_id', studentIds);
      }
    } catch (rbErr) {
      console.error('[ArixSchool v2] rolloverExecute rollback error:', rbErr?.message || rbErr);
    }
  }

  try {
    if (mode === 'promote') {
      const { error } = await db.from('student_profiles').update({ class_id: toClassId }).eq('school_id', user.school_id).eq('class_id', fromClassId).in('user_id', studentIds);
      if (error) throw new Error('Student promotion failed.');
      promoted = true;
    } else {
      const existingAlumni = await qRows(
        db.from('school_module_records').select('student_id').eq('school_id', user.school_id).eq('module_key', 'alumni').in('student_id', studentIds).limit(300),
        'existing alumni check'
      );
      const alreadyAlumni = new Set(existingAlumni.map(a => a.student_id));
      const alumniRows = activeUsers.filter(u => !alreadyAlumni.has(u.id)).map(u => ({
        school_id: user.school_id, module_key: 'alumni', title: u.full_name,
        data: { full_name: u.full_name, student_id: u.id, graduation_year: gradYear, consent_to_contact: false },
        status: 'active', student_id: u.id, created_by: user.id, updated_by: user.id
      }));
      if (alumniRows.length) {
        const { data: insAlumni, error: alumErr } = await db.from('school_module_records').insert(alumniRows).select('id');
        if (alumErr) throw new Error('Alumni record creation failed.');
        for (const r of (insAlumni || [])) if (r?.id) createdModuleRecordIds.push(r.id);
      }
      const { error: deactErr } = await db.from('school_users').update({ active: false }).eq('school_id', user.school_id).eq('role', 'student').in('id', studentIds);
      if (deactErr) throw new Error('Student account deactivation failed.');
      deactivated = true;
    }

    let newYearCreated = null;
    if (nextAcademicYear) {
      const existingYr = await qRows(
        db.from('school_module_records').select('id').eq('school_id', user.school_id).eq('module_key', 'academic_years').eq('title', nextAcademicYear).neq('status', 'archived').limit(1),
        'existing academic year check'
      );
      if (!existingYr.length) {
        const { data: insYr, error: yrErr } = await db.from('school_module_records').insert({
          school_id: user.school_id, module_key: 'academic_years', title: nextAcademicYear,
          data: { year_name: nextAcademicYear, status: 'planning' }, status: 'active', created_by: user.id, updated_by: user.id
        }).select('id').single();
        if (yrErr) throw new Error('Next academic year creation failed.');
        if (insYr?.id) createdModuleRecordIds.push(insYr.id);
      }
      newYearCreated = nextAcademicYear;
    }

    if (copyTimetable) {
      const tt = await qRows(db.from('school_module_records').select('title,data').eq('school_id', user.school_id).eq('module_key', 'timetable').eq('class_id', fromClassId).neq('status', 'archived').limit(100), 'copy timetable');
      if (tt.length) {
        const { data: insTt, error: ttErr } = await db.from('school_module_records').insert(tt.map(r => ({
          school_id: user.school_id, module_key: 'timetable', title: r.title,
          data: { ...(r.data || {}), class_id: toClassId, academic_year: newYearCreated || r.data?.academic_year || '' },
          status: 'draft', class_id: toClassId, created_by: user.id, updated_by: user.id
        }))).select('id');
        if (ttErr) throw new Error('Timetable copy failed.');
        for (const r of (insTt || [])) if (r?.id) createdModuleRecordIds.push(r.id);
      }
    }

    if (mode === 'graduate') await Promise.all(studentIds.map(sid => invalidateUserSessions(sid)));
    await audit(db, user, 'academic_year_rollover', 'class', fromClassId, { mode, toClassId, count: studentIds.length, newYearCreated });
    return { ok: true, count: studentIds.length, mode, newYearCreated };
  } catch (err) {
    await rollbackRollover();
    if (err.status) throw err;
    throw new Error(err.message || 'Academic year rollover failed. All changes were rolled back.');
  }
}

// ============================================================
// 8. ADVANCED GRADEBOOK 2.0 (Section 5.1)
// ============================================================
async function gradebookLoad(db, user, body) {
  requireUser(user, ['principal', 'teacher']);
  const classId = textField(body.classId, 'Class ID', 36, 36);
  if (!validUuid(classId)) fail(400, 'Choose a valid class.');
  let authorizedSubjectIds = null;
  if (user.role === 'teacher') {
    const [allowed, authSubj] = await Promise.all([
      teacherClassIds(db, user),
      teacherAuthorizedSubjects(db, user, classId)
    ]);
    if (!allowed.includes(classId)) fail(403, 'You are not assigned to this class.');
    authorizedSubjectIds = authSubj.subjectIds;
  }
  const [profiles, allAssessments, subjects] = await Promise.all([
    qRows(db.from('student_profiles').select('user_id,roll_no').eq('school_id', user.school_id).eq('class_id', classId).limit(250), 'gb profiles'),
    qRows(db.from('assessments').select('*').eq('school_id', user.school_id).eq('class_id', classId).order('assessment_date', { ascending: true }).limit(60), 'gb assessments'),
    qRows(db.from('school_subjects').select('id,name,teacher_id').eq('school_id', user.school_id).eq('class_id', classId).limit(100), 'gb subjects')
  ]);
  // Strictly scope assessments to subjects the teacher is authorised to teach in this class
  const assessments = authorizedSubjectIds
    ? allAssessments.filter(a => a.subject_id && authorizedSubjectIds.has(a.subject_id))
    : allAssessments;

  const sids = profiles.map(p => p.user_id);
  const aids = assessments.map(a => a.id);
  const [users, scores, draftRows] = await Promise.all([
    qRowsInChunks(chunk => db.from('school_users').select('id,full_name,login_id,active').eq('school_id', user.school_id).in('id', chunk).eq('active', true).limit(200), sids, 'gb students'),
    qRowsInChunks(chunk => db.from('assessment_scores').select('*').eq('school_id', user.school_id).in('assessment_id', chunk).limit(6000), aids, 'gb scores').then(hot => readAssessmentScoresMerged(db, user.school_id, hot, { classId, assessmentIds: aids, limit: 6000 })),
    aids.length ? qRowsOptional(db.from('school_module_records').select('id,student_id,class_id,data,status').eq('school_id', user.school_id).eq('module_key', 'gradebook_drafts').eq('class_id', classId).eq('status', 'draft').limit(6000), 'gb drafts') : Promise.resolve([])
  ]);
  const uMap = new Map(users.map(u => [u.id, u]));
  const subMap = new Map(subjects.map(s => [s.id, s.name]));
  const allowedAssSet = new Set(aids);

  const publishedScores = {};
  const draftScores = {};
  const scoreMap = {};
  for (const sc of scores) {
    const val = scoreMarksOf(sc);
    if (val === null) continue;
    const key = `${sc.student_id}:${sc.assessment_id}`;
    if (sc.is_published === false || String(sc.status || '').toLowerCase() === 'draft') {
      draftScores[key] = val;
    } else {
      publishedScores[key] = val;
    }
    scoreMap[key] = val;
  }
  for (const dr of draftRows) {
    const aid = dr.data?.assessment_id;
    const sid = dr.student_id || dr.data?.student_id;
    const val = Number(dr.data?.marks_obtained);
    if (!aid || !sid || !allowedAssSet.has(aid) || !Number.isFinite(val)) continue;
    const key = `${sid}:${aid}`;
    draftScores[key] = val;
    scoreMap[key] = val;
  }

  const studentRows = profiles
    .map(p => {
      const u = uMap.get(p.user_id);
      if (!u) return null;
      return { id: u.id, fullName: u.full_name, loginId: u.login_id, rollNo: p.roll_no || '' };
    })
    .filter(Boolean)
    .sort((a, b) => String(a.rollNo || '').localeCompare(String(b.rollNo || ''), undefined, { numeric: true }) || a.fullName.localeCompare(b.fullName));

  return {
    ok: true,
    students: studentRows,
    assessments: assessments.map(a => ({
      ...a,
      title: assessmentTitleOf(a),
      max_marks: assessmentMaxMarksOf(a),
      subjectName: subMap.get(a.subject_id) || ''
    })),
    scores: scoreMap,
    publishedScores,
    draftScores,
    draftCount: Object.keys(draftScores).length
  };
}

async function gradebookSave(db, user, body) {
  requireUser(user, ['principal', 'teacher']);
  const classId = textField(body.classId, 'Class ID', 36, 36);
  if (!validUuid(classId)) fail(400, 'Choose a valid class.');
  const finalize = Boolean(body.finalize);

  let authorizedSubjectIds = null;
  if (user.role === 'teacher') {
    const [allowed, authSubj] = await Promise.all([
      teacherClassIds(db, user),
      teacherAuthorizedSubjects(db, user, classId)
    ]);
    if (!allowed.includes(classId)) fail(403, 'You are not assigned to this class.');
    authorizedSubjectIds = authSubj.subjectIds;
  }

  const [profiles, assessments] = await Promise.all([
    qRows(db.from('student_profiles').select('user_id').eq('school_id', user.school_id).eq('class_id', classId).limit(300), 'gb valid students'),
    qRows(db.from('assessments').select('*').eq('school_id', user.school_id).eq('class_id', classId).limit(100), 'gb valid assessments')
  ]);
  const validStudents = new Set(profiles.map(p => p.user_id));
  const assById = new Map(assessments.map(a => [a.id, a]));

  // Load existing drafts for this class so Save Draft updates cleanly and Finalise publishes drafts too
  const existingDraftRows = await qRows(
    db.from('school_module_records').select('id,student_id,data,version')
      .eq('school_id', user.school_id).eq('module_key', 'gradebook_drafts').eq('class_id', classId).eq('status', 'draft').limit(6000),
    'gb existing drafts'
  );
  const existingDraftByKey = new Map();
  for (const dr of existingDraftRows) {
    const aid = dr.data?.assessment_id;
    const sid = dr.student_id || dr.data?.student_id;
    if (aid && sid) existingDraftByKey.set(`${sid}:${aid}`, dr);
  }

  let entries = Array.isArray(body.entries) ? body.entries : [];
  // When finalizing with no new dirty entries, allow publishing all existing authorised drafts in this class
  if (finalize && !entries.length && existingDraftRows.length) {
    entries = existingDraftRows
      .filter(dr => {
        const a = assById.get(dr.data?.assessment_id);
        if (!a) return false;
        if (authorizedSubjectIds && (!a.subject_id || !authorizedSubjectIds.has(a.subject_id))) return false;
        return validStudents.has(dr.student_id || dr.data?.student_id);
      })
      .map(dr => ({
        studentId: dr.student_id || dr.data?.student_id,
        assessmentId: dr.data?.assessment_id,
        marks: Number(dr.data?.marks_obtained)
      }));
  }

  if (!entries.length || entries.length > 1500) fail(400, 'Submit between 1 and 1500 mark entries.');

  const validatedEntries = [];
  const seenKeys = new Set();
  for (const e of entries) {
    const sid = e?.studentId;
    const aid = e?.assessmentId;
    if (!validStudents.has(sid) || !assById.has(aid)) {
      fail(400, 'One or more mark entries reference a student or assessment outside this class.');
    }
    const ass = assById.get(aid);
    // CRITICAL: Validate teacher-to-class-to-subject assignment for EVERY assessment!
    if (authorizedSubjectIds && (!ass.subject_id || !authorizedSubjectIds.has(ass.subject_id))) {
      fail(403, `You are not authorised to modify marks for "${assessmentTitleOf(ass)}" (subject not assigned to you).`);
    }
    const m = Number(e.marks);
    const maxM = assessmentMaxMarksOf(ass);
    if (!Number.isFinite(m) || m < 0 || m > maxM) {
      fail(400, `Marks must be between 0 and ${maxM}.`);
    }
    const key = `${sid}:${aid}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    validatedEntries.push({
      studentId: sid,
      assessmentId: aid,
      marks: Math.round(m * 100) / 100
    });
  }

  // DRAFT MODE: Store strictly in separate unpublished draft storage (`gradebook_drafts`).
  // NEVER write unpublished drafts into `assessment_scores`!
  if (!finalize) {
    const nowIso = new Date().toISOString();
    const toInsert = [];
    for (const item of validatedEntries) {
      const key = `${item.studentId}:${item.assessmentId}`;
      const existing = existingDraftByKey.get(key);
      const draftData = {
        class_id: classId,
        assessment_id: item.assessmentId,
        student_id: item.studentId,
        marks_obtained: item.marks,
        entered_by: user.id,
        updated_at: nowIso
      };
      if (existing) {
        const { error: uErr } = await db.from('school_module_records').update({
          data: draftData,
          updated_by: user.id,
          updated_at: nowIso,
          version: (existing.version || 1) + 1
        }).eq('id', existing.id).eq('school_id', user.school_id);
        if (uErr) throw new Error('Gradebook draft update failed.');
      } else {
        toInsert.push({
          school_id: user.school_id,
          module_key: 'gradebook_drafts',
          title: `Draft:${item.assessmentId}:${item.studentId}`,
          data: draftData,
          status: 'draft',
          student_id: item.studentId,
          class_id: classId,
          created_by: user.id,
          updated_by: user.id
        });
      }
    }
    if (toInsert.length) {
      const { error: insErr } = await db.from('school_module_records').insert(toInsert);
      if (insErr) throw new Error('Gradebook draft save failed.');
    }
    await audit(db, user, 'gradebook_draft_saved', 'class', classId, { count: validatedEntries.length, final: false });
    return { ok: true, saved: validatedEntries.length, mode: 'draft', published: false };
  }

  // FINALISE / PUBLISH MODE: Write published marks to `assessment_scores` and clear matching drafts
  const assIds = [...new Set(validatedEntries.map(r => r.assessmentId))];
  const existingScores = await qRows(
    db.from('assessment_scores').select('*').eq('school_id', user.school_id).in('assessment_id', assIds).limit(2000),
    'gb prior scores'
  ).catch(() => []);
  const priorMap = new Map(existingScores.map(s => [`${s.student_id}:${s.assessment_id}`, scoreMarksOf(s)]));
  const scoreCorrections = [];
  const publishedAt = new Date().toISOString();
  const upsertRows = validatedEntries.map(r => {
    const k = `${r.studentId}:${r.assessmentId}`;
    if (priorMap.has(k) && priorMap.get(k) !== r.marks) {
      scoreCorrections.push({ studentId: r.studentId, assessmentId: r.assessmentId, from: priorMap.get(k), to: r.marks });
    }
    return {
      school_id: user.school_id,
      class_id: classId,
      assessment_id: r.assessmentId,
      student_id: r.studentId,
      obtained_marks: r.marks,
      recorded_by: user.id,
      is_published: true,
      published_at: publishedAt
    };
  });

  let { error: pubErr } = await db.from('assessment_scores').upsert(upsertRows, { onConflict: 'assessment_id,student_id' });
  // Graceful compatibility if DB migration hasn't added is_published/published_at yet
  if (pubErr && (String(pubErr.code || '') === '42703' || String(pubErr.message || '').toLowerCase().includes('column'))) {
    const compatRows = upsertRows.map(({ is_published, published_at, ...rest }) => rest);
    const retry = await db.from('assessment_scores').upsert(compatRows, { onConflict: 'assessment_id,student_id' });
    pubErr = retry.error;
  }
  if (pubErr) throw new Error('Gradebook publish failed.');

  // Clear published drafts
  const draftIdsToClear = validatedEntries
    .map(r => existingDraftByKey.get(`${r.studentId}:${r.assessmentId}`)?.id)
    .filter(Boolean);
  if (draftIdsToClear.length) {
    await db.from('school_module_records').delete().eq('school_id', user.school_id).eq('module_key', 'gradebook_drafts').in('id', draftIdsToClear);
  }

  await audit(db, user, 'gradebook_saved', 'class', classId, {
    count: upsertRows.length,
    final: true,
    correctionsCount: scoreCorrections.length,
    correctionsSample: scoreCorrections.slice(0, 15)
  });

  const affectedStudents = [...new Set(upsertRows.map(r => r.student_id))];
  const notifReport = await notifyStudentsAndParentsDetailed(db, {
    schoolId: user.school_id,
    studentIds: affectedStudents,
    category: 'marks',
    buildForStudent: () => ({ title: 'Assessment Marks Published', body: 'New assessment marks have been published to your gradebook.' }),
    buildForParent: ({ studentName }) => ({ title: `Marks Published: ${studentName}`, body: `New assessment marks for ${studentName} are now available.` })
  });
  if (!notifReport.ok) {
    notifReport.warning = `Marks were published, but ${notifReport.failed} notification(s) failed to deliver.`;
    await audit(db, user, 'notification_delivery_failed', 'gradebook', classId, { failed: notifReport.failed, errors: notifReport.errors.slice(0, 5) }).catch(() => {});
  }

  return {
    ok: true,
    saved: upsertRows.length,
    mode: 'published',
    published: true,
    notifications: notifReport,
    warning: notifReport.warning || undefined
  };
}

// ============================================================
// 9. ATTENDANCE 2.0 (Section 4)
// ============================================================
async function attendance2Load(db, user, body) {
  requireUser(user, ['principal', 'teacher']);
  const classId = textField(body.classId, 'Class ID', 36, 36);
  const date = validDateStr(body.date || todayIso(), 'Attendance date');
  if (!validUuid(classId)) fail(400, 'Choose a valid class.');
  if (user.role === 'teacher') {
    const allowed = await teacherClassIds(db, user);
    if (!allowed.includes(classId)) fail(403, 'You are not assigned to this class.');
  }
  const periodLabel = body.periodLabel ? textField(body.periodLabel, 'Period', 1, 40) : null;
  const [profiles, hotExisting] = await Promise.all([
    qRows(db.from('student_profiles').select('user_id,roll_no').eq('school_id', user.school_id).eq('class_id', classId).limit(250), 'att2 profiles'),
    periodLabel
      ? qRowsOptional(db.from('period_attendance').select('student_id,status,remarks').eq('school_id', user.school_id).eq('class_id', classId).eq('attendance_date', date).eq('period_label', periodLabel).limit(300), 'att2 period')
      : qRows(db.from('attendance').select('student_id,status,remarks').eq('school_id', user.school_id).eq('class_id', classId).eq('attendance_date', date).limit(300), 'att2 daily')
  ]);
  const existing = await readAttendanceMerged(db, user.school_id, hotExisting, {
    classId, fromDate: date, toDate: date, periodLabel, isPeriod: Boolean(periodLabel), limit: 300
  });
  const sids = profiles.map(p => p.user_id);
  const users = await qRowsInChunks(chunk => db.from('school_users').select('id,full_name,login_id,active').eq('school_id', user.school_id).in('id', chunk).eq('active', true).limit(200), sids, 'att2 users');
  const uMap = new Map(users.map(u => [u.id, u]));
  const exMap = new Map(existing.map(r => [r.student_id, r]));

  const roster = profiles
    .map(p => {
      const u = uMap.get(p.user_id);
      if (!u) return null;
      const cur = exMap.get(u.id);
      return { studentId: u.id, fullName: u.full_name, loginId: u.login_id, rollNo: p.roll_no || '', status: cur?.status || '', remarks: cur?.remarks || '' };
    })
    .filter(Boolean)
    .sort((a, b) => String(a.rollNo || '').localeCompare(String(b.rollNo || ''), undefined, { numeric: true }) || a.fullName.localeCompare(b.fullName));

  return { ok: true, date, periodLabel, alreadySaved: existing.length > 0, isPastDate: date < todayIso(), roster };
}

async function attendance2Save(db, user, body) {
  requireUser(user, ['principal', 'teacher']);
  const classId = textField(body.classId, 'Class ID', 36, 36);
  const date = validDateStr(body.date || todayIso(), 'Attendance date');
  if (!validUuid(classId)) fail(400, 'Choose a valid class.');
  if (user.role === 'teacher') {
    const allowed = await teacherClassIds(db, user);
    if (!allowed.includes(classId)) fail(403, 'You are not assigned to this class.');
  }
  const periodLabel = body.periodLabel ? textField(body.periodLabel, 'Period', 1, 40) : null;
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length || rows.length > 250) fail(400, 'Submit between 1 and 250 students.');

  const validStatuses = new Set(['present', 'absent', 'late', 'excused']);
  const ids = rows.map(r => r?.studentId);
  if (ids.some(x => !validUuid(x)) || new Set(ids).size !== ids.length) fail(400, 'Invalid or duplicate student IDs.');
  for (const r of rows) if (!validStatuses.has(r.status)) fail(400, 'Every student must have a valid status (present, absent, late, excused).');

  const profiles = await qRows(db.from('student_profiles').select('user_id').eq('school_id', user.school_id).eq('class_id', classId).in('user_id', ids).limit(250), 'att2 roster check');
  if (profiles.length !== ids.length) fail(400, 'All students must belong to the selected class.');

  // Check if editing previously saved attendance -> require mandatory correction reason
  const hotExisting = periodLabel
    ? await qRows(db.from('period_attendance').select('student_id,status,attendance_date,period_label').eq('school_id', user.school_id).eq('class_id', classId).eq('attendance_date', date).eq('period_label', periodLabel).limit(300), 'att2 existing period')
    : await qRows(db.from('attendance').select('student_id,status,attendance_date').eq('school_id', user.school_id).eq('class_id', classId).eq('attendance_date', date).limit(300), 'att2 existing daily');
  const existing = await readAttendanceMerged(db, user.school_id, hotExisting, {
    classId, fromDate: date, toDate: date, periodLabel: periodLabel || null, isPeriod: Boolean(periodLabel), limit: 300
  });

  const exMap = new Map(existing.map(x => [x.student_id, x.status]));
  const changes = rows.filter(r => exMap.has(r.studentId) && exMap.get(r.studentId) !== r.status);
  let correctionReason = body.correctionReason ? textField(body.correctionReason, 'Correction reason', 3, 500) : null;
  if (changes.length > 0 && date < todayIso() && !correctionReason) {
    fail(400, 'Editing previous attendance requires a mandatory correction reason.');
  }

  if (periodLabel) {
    const payload = rows.map(r => ({
      school_id: user.school_id, class_id: classId, student_id: r.studentId, attendance_date: date,
      period_label: periodLabel, status: r.status, remarks: r.remarks ? textField(r.remarks, 'Remarks', 0, 500) : '',
      marked_by: user.id, updated_at: new Date().toISOString()
    }));
    const { error } = await db.from('period_attendance').upsert(payload, { onConflict: 'school_id,student_id,attendance_date,period_label' });
    if (error) throw new Error('Period attendance save failed');
  } else {
    const payload = rows.map(r => ({
      school_id: user.school_id, class_id: classId, student_id: r.studentId, attendance_date: date,
      status: r.status, remarks: r.remarks ? textField(r.remarks, 'Remarks', 0, 500) : '',
      marked_by: user.id
    }));
    const { error } = await db.from('attendance').upsert(payload, { onConflict: 'student_id,attendance_date' });
    if (error) throw new Error('Daily attendance save failed');
  }

  if (changes.length > 0 && correctionReason) {
    try {
      await db.from('school_module_records').insert(changes.slice(0, 50).map(ch => ({
        school_id: user.school_id, module_key: 'attendance_corrections',
        title: `Attendance correction (${date})`,
        data: { class_id: classId, student_id: ch.studentId, attendance_date: date, old_status: exMap.get(ch.studentId), new_status: ch.status, reason: correctionReason, corrected_by_name: user.full_name },
        status: 'active', student_id: ch.studentId, class_id: classId, created_by: user.id, updated_by: user.id
      })));
    } catch {}
  }

  await audit(db, user, 'attendance_2_saved', 'class', classId, { date, periodLabel, count: rows.length, corrections: changes.length });

  // Notify students & parents of absent/late students — never silently swallow failures
  const alertIds = rows.filter(r => r.status === 'absent' || r.status === 'late').map(r => r.studentId);
  let notifReport = { ok: true, attempted: 0, delivered: 0, failed: 0, skippedByPreference: 0, errors: [] };
  if (alertIds.length) {
    const statusMap = new Map(rows.map(r => [r.studentId, r.status]));
    notifReport = await notifyStudentsAndParentsDetailed(db, {
      schoolId: user.school_id, studentIds: alertIds, category: 'attendance', eventDate: date,
      buildForStudent: ({ studentId }) => ({ title: `Attendance (${date}): ${(statusMap.get(studentId) || '').toUpperCase()}`, body: `You were marked ${statusMap.get(studentId)} on ${date}${periodLabel ? ' (' + periodLabel + ')' : ''}.` }),
      buildForParent: ({ studentId, studentName, classLabel }) => ({ title: `Attendance Alert: ${studentName}`, body: `${studentName} (${classLabel}) was marked ${statusMap.get(studentId)} on ${date}${periodLabel ? ' (' + periodLabel + ')' : ''}.` })
    });
    if (!notifReport.ok) {
      notifReport.warning = `Attendance was saved, but ${notifReport.failed} alert notification(s) failed to deliver.`;
      await audit(db, user, 'notification_delivery_failed', 'attendance', classId, {
        date, periodLabel, failed: notifReport.failed, attempted: notifReport.attempted, errors: notifReport.errors.slice(0, 5)
      }).catch(() => {});
    }
  }

  return {
    ok: true,
    saved: rows.length,
    correctionsLogged: changes.length,
    notifications: notifReport,
    warning: notifReport.warning || undefined
  };
}

async function attendance2MonthlyReport(db, user, body) {
  requireUser(user, ['principal', 'teacher']);
  const classId = textField(body.classId, 'Class ID', 36, 36);
  const month = textField(body.month || todayIso().slice(0, 7), 'Month', 7, 7);
  if (!validUuid(classId) || !/^\d{4}-\d{2}$/.test(month)) fail(400, 'Choose a valid class and YYYY-MM month.');
  if (user.role === 'teacher') {
    const allowed = await teacherClassIds(db, user);
    if (!allowed.includes(classId)) fail(403, 'You are not assigned to this class.');
  }
  const start = `${month}-01`;
  const [y, m] = month.split('-').map(Number);
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);

  const [profiles, hotRecords] = await Promise.all([
    qRows(db.from('student_profiles').select('user_id,roll_no').eq('school_id', user.school_id).eq('class_id', classId).limit(250), 'month profiles'),
    qRows(db.from('attendance').select('student_id,attendance_date,status').eq('school_id', user.school_id).eq('class_id', classId).gte('attendance_date', start).lte('attendance_date', end).limit(8000), 'month att')
  ]);
  const records = await readAttendanceMerged(db, user.school_id, hotRecords, {
    classId, fromDate: start, toDate: end, isPeriod: false, limit: 8000
  });
  const sids = profiles.map(p => p.user_id);
  const users = await qRowsInChunks(chunk => db.from('school_users').select('id,full_name,active').eq('school_id', user.school_id).in('id', chunk).eq('active', true).limit(200), sids, 'month users');
  const uMap = new Map(users.map(u => [u.id, u]));

  const summary = profiles.map(p => {
    const u = uMap.get(p.user_id);
    if (!u) return null;
    const my = records.filter(r => r.student_id === u.id);
    const present = my.filter(r => r.status === 'present').length;
    const late = my.filter(r => r.status === 'late').length;
    const absent = my.filter(r => r.status === 'absent').length;
    const excused = my.filter(r => r.status === 'excused').length;
    const pct = my.length ? Math.round(((present + late) / my.length) * 100) : null;
    const byDate = {};
    for (const r of my) byDate[r.attendance_date] = r.status;
    return { studentId: u.id, fullName: u.full_name, rollNo: p.roll_no || '', present, late, absent, excused, total: my.length, percent: pct, repeatedAbsence: absent >= 3, byDate };
  }).filter(Boolean).sort((a, b) => String(a.rollNo).localeCompare(String(b.rollNo), undefined, { numeric: true }));

  return { ok: true, month, start, end, summary };
}

// ============================================================
// 10. BULK OPERATIONS (Section 3.3)
// ============================================================
async function bulkOperation(db, user, body) {
  requireUser(user, ['principal', 'teacher', 'accountant']);
  await rateLimit(`bulk:${user.id}`, 30, 3600);
  const op = textField(body.operation, 'Bulk operation', 3, 40);
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids)].filter(validUuid) : [];
  if (!ids.length || ids.length > 250) fail(400, 'Select between 1 and 250 records.');

  if (op === 'assign_class') {
    requireUser(user, ['principal']);
    const targetClassId = textField(body.targetClassId, 'Target class', 36, 36);
    if (!validUuid(targetClassId)) fail(400, 'Choose a valid target class.');
    const cls = await qOne(db.from('school_classes').select('id').eq('id', targetClassId).eq('school_id', user.school_id).maybeSingle(), 'bulk class');
    if (!cls) fail(404, 'Target class not found.');
    const { error } = await db.from('student_profiles').update({ class_id: targetClassId }).eq('school_id', user.school_id).in('user_id', ids);
    if (error) throw new Error('Bulk class assignment failed');
    await audit(db, user, 'bulk_assign_class', 'class', targetClassId, { count: ids.length });
    return { ok: true, affected: ids.length };
  }

  if (op === 'set_active') {
    requireUser(user, ['principal']);
    const active = Boolean(body.active);
    const safeIds = ids.filter(id => id !== user.id);
    if (!safeIds.length) fail(400, 'You cannot deactivate your own account.');
    const { error } = await db.from('school_users').update({ active }).eq('school_id', user.school_id).in('id', safeIds);
    if (error) throw new Error('Bulk account update failed');
    if (!active) {
      await db.from('school_sessions').delete().eq('school_id', user.school_id).in('user_id', safeIds).catch(() => {});
    }
    await audit(db, user, active ? 'bulk_activate_accounts' : 'bulk_deactivate_accounts', 'school_user', null, { count: safeIds.length });
    return { ok: true, affected: safeIds.length };
  }

  if (op === 'publish_report_cards') {
    requireUser(user, ['principal', 'teacher']);
    let allowedIds = ids;
    if (user.role === 'teacher') {
      const myClasses = await teacherClassIds(db, user);
      if (!myClasses.length) fail(403, 'You are not assigned to any classes.');
      const rcRows = await qRows(
        db.from('school_module_records').select('id,student_id,class_id').eq('school_id', user.school_id).eq('module_key', 'report_cards').in('id', ids).limit(250),
        'bulk rc scope'
      );
      const stuIds = [...new Set(rcRows.map(r => r.student_id).filter(Boolean))];
      const profs = stuIds.length ? await qRows(db.from('student_profiles').select('user_id,class_id').eq('school_id', user.school_id).in('user_id', stuIds).limit(250), 'bulk rc profs') : [];
      const stuClass = new Map(profs.map(p => [p.user_id, p.class_id]));
      allowedIds = rcRows.filter(r => myClasses.includes(r.class_id || stuClass.get(r.student_id))).map(r => r.id);
      if (!allowedIds.length) fail(403, 'None of the selected report cards belong to your assigned classes.');
    }
    const { data, error } = await db.from('school_module_records').update({ status: 'published', updated_by: user.id, updated_at: new Date().toISOString() })
      .eq('school_id', user.school_id).eq('module_key', 'report_cards').in('id', allowedIds).select('id');
    if (error) throw new Error('Bulk report card publish failed');
    await audit(db, user, 'bulk_publish_report_cards', 'report_cards', null, { count: data?.length || 0 });
    return { ok: true, affected: data?.length || 0 };
  }

  if (op === 'archive_records' || op === 'restore_records') {
    requireUser(user, ['principal']);
    const targetStatus = op === 'archive_records' ? 'archived' : 'active';
    const { data, error } = await db.from('school_module_records').update({ status: targetStatus, updated_by: user.id, updated_at: new Date().toISOString() })
      .eq('school_id', user.school_id).in('id', ids).select('id');
    if (error) throw new Error('Bulk record status update failed');
    await audit(db, user, op, 'school_module_records', null, { count: data?.length || 0 });
    return { ok: true, affected: data?.length || 0 };
  }

  if (op === 'assign_teacher_subjects') {
    requireUser(user, ['principal']);
    const teacherId = textField(body.teacherId, 'Teacher ID', 36, 36);
    if (!validUuid(teacherId)) fail(400, 'Choose a valid teacher.');
    const t = await qOne(db.from('school_users').select('id').eq('id', teacherId).eq('school_id', user.school_id).eq('role', 'teacher').eq('active', true).maybeSingle(), 'bulk teacher');
    if (!t) fail(404, 'Active teacher not found.');
    const { data, error } = await db.from('school_subjects').update({ teacher_id: teacherId }).eq('school_id', user.school_id).in('id', ids).select('id');
    if (error) throw new Error('Bulk subject assignment failed');
    await audit(db, user, 'bulk_assign_teacher_subjects', 'school_subjects', teacherId, { count: data?.length || 0 });
    return { ok: true, affected: data?.length || 0 };
  }

  fail(400, 'Unsupported bulk operation.');
}

// ============================================================
// 11. COMMON IMPORT CENTRE (Section 3.4)
// ============================================================
async function importValidateAndCommit(db, user, body, commit = false) {
  requireUser(user, ['principal', 'teacher', 'accountant', 'librarian']);
  if (commit) await rateLimit(`import:commit:${user.id}`, 15, 3600);
  const importType = textField(body.importType, 'Import type', 3, 40);
  let rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length && body.xlsxBase64) {
    const parsedXlsx = parseXlsxBase64(body.xlsxBase64, 251);
    rows = parsedXlsx.rows;
  }
  if (!rows.length || rows.length > 250) fail(400, 'Provide between 1 and 250 rows to import.');

  const errors = [];
  const validRows = [];
  const seenKeys = new Set();

  if (importType === 'students') {
    requireUser(user, ['principal']);
    const classId = textField(body.classId, 'Class ID', 36, 36);
    if (!validUuid(classId)) fail(400, 'Choose a target class for student import.');
    const targetCls = await qOne(db.from('school_classes').select('id').eq('id', classId).eq('school_id', user.school_id).maybeSingle(), 'import target class');
    if (!targetCls) fail(404, 'Selected class does not belong to this school.');
    const existingProfs = await qRows(db.from('student_profiles').select('user_id,roll_no').eq('school_id', user.school_id).eq('class_id', classId).limit(500), 'existing class rolls');
    const existingRolls = new Set(existingProfs.map(p => String(p.roll_no || '').trim().toLowerCase()).filter(Boolean));
    rows.forEach((r, idx) => {
      const name = String(r.full_name || r.name || '').trim();
      const roll = String(r.roll_no || r.roll || '').trim();
      const mobile = String(r.mobile || r.phone || '').trim();
      if (name.length < 2) return errors.push({ row: idx + 1, field: 'full_name', message: 'Student name is required (min 2 chars).' });
      const key = `${name.toLowerCase()}|${roll.toLowerCase()}`;
      if (seenKeys.has(key)) return errors.push({ row: idx + 1, field: 'roll_no', message: 'Duplicate student row in upload.' });
      if (roll && existingRolls.has(roll.toLowerCase())) return errors.push({ row: idx + 1, field: 'roll_no', message: `Roll number "${roll}" already exists in this class.` });
      seenKeys.add(key);
      validRows.push({ full_name: name.slice(0, 120), roll_no: roll.slice(0, 40) || null, mobile: mobile.slice(0, 32) || null, house: String(r.house || '').trim().slice(0, 60) || null });
    });
    if (!commit) return { ok: true, total: rows.length, validCount: validRows.length, errorCount: errors.length, errors, preview: validRows.slice(0, 20) };
    if (errors.length) fail(400, `Fix ${errors.length} invalid or duplicate row(s) before committing.`);
    const prepared = [];
    const created = [];
    for (const r of validRows) {
      const loginId = randomId('ARX-STU-', 6);
      const password = randomPassword(18);
      const h = await hashPassword(password);
      prepared.push({ ...r, loginId, password, password_salt: h.password_salt, password_hash: h.password_hash });
      created.push({ fullName: r.full_name, rollNo: r.roll_no || '', loginId, password });
    }
    // Prefer atomic transactional RPC when provisioned
    let committedViaRpc = false;
    if (typeof db.rpc === 'function') {
      const sqlRows = prepared.map(p => ({
        login_id: p.loginId, full_name: p.full_name, password_salt: p.password_salt, password_hash: p.password_hash,
        class_id: classId, roll_no: p.roll_no, mobile: p.mobile, house: p.house
      }));
      const { data: rpcRes, error: rpcErr } = await db.rpc('bulk_create_student_accounts', {
        p_school_id: user.school_id, p_created_by: user.id, p_students: sqlRows
      });
      if (!rpcErr && rpcRes?.ok === true && Number(rpcRes.count) === prepared.length) {
        committedViaRpc = true;
      } else if (rpcErr && !isMissingRpcError(rpcErr)) {
        if (rpcErr.code === '23505') fail(409, 'Conflict with an existing student ID or roll number. No students were imported.');
        throw new Error('Atomic student import failed. No students were imported.');
      } else if (rpcRes && rpcRes.ok === false) {
        fail(409, 'Student import conflict detected. No students were imported.');
      }
    }
    // Atomic batch insert + compensating rollback fallback
    if (!committedViaRpc) {
      const userInsertRows = prepared.map(p => ({
        school_id: user.school_id, role: 'student', login_id: p.loginId, full_name: p.full_name,
        password_salt: p.password_salt, password_hash: p.password_hash, active: true
      }));
      const { data: insertedUsers, error: ue } = await db.from('school_users').insert(userInsertRows).select('id,login_id');
      if (ue || !insertedUsers || insertedUsers.length !== prepared.length) {
        if (insertedUsers?.length) {
          await db.from('school_users').delete().eq('school_id', user.school_id).in('id', insertedUsers.map(x => x.id));
        }
        if (ue?.code === '23505') fail(409, 'Conflict with an existing student login ID. No students were imported.');
        throw new Error('Student account batch insert failed. No students were imported.');
      }
      const idByLogin = new Map(insertedUsers.map(u => [u.login_id, u.id]));
      const profileRows = prepared.map(p => ({
        school_id: user.school_id, user_id: idByLogin.get(p.loginId), class_id: classId,
        roll_no: p.roll_no, mobile: p.mobile, house: p.house
      }));
      const { error: pe } = await db.from('student_profiles').insert(profileRows);
      if (pe) {
        // Roll back ALL created student accounts so partial import cannot happen
        await db.from('student_profiles').delete().eq('school_id', user.school_id).in('user_id', insertedUsers.map(x => x.id));
        await db.from('school_users').delete().eq('school_id', user.school_id).in('id', insertedUsers.map(x => x.id));
        if (pe.code === '23505') fail(409, 'A roll number already exists in this class. No students were imported.');
        throw new Error('Student profile batch insert failed. All changes were rolled back.');
      }
    }
    await audit(db, user, 'import_students_committed', 'class', classId, { count: created.length });
    return { ok: true, imported: created.length, credentials: created };
  }

  if (importType === 'staff') {
    requireUser(user, ['principal']);
    const allowedRoles = new Set(['teacher', 'librarian', 'accountant', 'transport_manager', 'hr_manager', 'admissions_officer', 'staff']);
    const existingEmails = new Set((await qRows(db.from('school_users').select('email').eq('school_id', user.school_id).not('email', 'is', null).limit(1000), 'staff emails')).map(x => String(x.email).toLowerCase()));
    rows.forEach((r, idx) => {
      const name = String(r.full_name || r.name || '').trim();
      const role = String(r.role || 'teacher').trim().toLowerCase();
      const email = String(r.email || '').trim().toLowerCase();
      if (name.length < 2) return errors.push({ row: idx + 1, field: 'full_name', message: 'Full name is required.' });
      if (!allowedRoles.has(role)) return errors.push({ row: idx + 1, field: 'role', message: `Unsupported role "${role}".` });
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return errors.push({ row: idx + 1, field: 'email', message: 'Invalid email format.' });
      if (email && (existingEmails.has(email) || seenKeys.has(email))) return errors.push({ row: idx + 1, field: 'email', message: `Email "${email}" is already in use.` });
      if (email) seenKeys.add(email);
      validRows.push({ full_name: name.slice(0, 120), role, email: email || null });
    });
    if (!commit) return { ok: true, total: rows.length, validCount: validRows.length, errorCount: errors.length, errors, preview: validRows.slice(0, 20) };
    if (errors.length) fail(400, `Fix ${errors.length} invalid or duplicate row(s) before committing.`);
    const prefixes = { teacher: 'ARX-TCH-', librarian: 'ARX-LIB-', accountant: 'ARX-FIN-', transport_manager: 'ARX-TRN-', hr_manager: 'ARX-HR-', admissions_officer: 'ARX-ADM-', staff: 'ARX-STF-' };
    const staffInsertRows = [];
    const created = [];
    for (const r of validRows) {
      const loginId = randomId(prefixes[r.role] || 'ARX-STF-', 6);
      const password = randomPassword(20);
      const h = await hashPassword(password);
      staffInsertRows.push({
        school_id: user.school_id, role: r.role, login_id: loginId, email: r.email, full_name: r.full_name,
        password_salt: h.password_salt, password_hash: h.password_hash, active: true
      });
      created.push({ fullName: r.full_name, className: r.role, loginId, password });
    }
    // Single multi-row INSERT is atomic in PostgreSQL (all-or-nothing)
    const { error: ue } = await db.from('school_users').insert(staffInsertRows);
    if (ue) {
      if (ue.code === '23505') fail(409, 'One or more staff emails or login IDs conflict with existing accounts. No staff were imported.');
      throw new Error('Staff import failed. No staff accounts were created.');
    }
    await audit(db, user, 'import_staff_committed', 'school_user', null, { count: created.length });
    return { ok: true, imported: created.length, credentials: created };
  }

  if (importType === 'library_books') {
    requireUser(user, ['principal', 'librarian']);
    rows.forEach((r, idx) => {
      const title = String(r.title || '').trim();
      const copies = Number(r.total_copies ?? r.copies ?? 1);
      if (title.length < 1) return errors.push({ row: idx + 1, field: 'title', message: 'Book title is required.' });
      if (!Number.isInteger(copies) || copies < 1 || copies > 500) return errors.push({ row: idx + 1, field: 'total_copies', message: 'Copies must be an integer 1–500.' });
      validRows.push({
        school_id: user.school_id, title: title.slice(0, 200),
        author: String(r.author || '').trim().slice(0, 120) || null,
        isbn: String(r.isbn || '').trim().slice(0, 40) || null,
        category: String(r.category || '').trim().slice(0, 80) || null,
        shelf_location: String(r.shelf_location || r.shelf || '').trim().slice(0, 80) || null,
        total_copies: copies, available_copies: copies, status: 'active'
      });
    });
    if (!commit) return { ok: true, total: rows.length, validCount: validRows.length, errorCount: errors.length, errors, preview: validRows.slice(0, 20) };
    if (errors.length) fail(400, `Fix ${errors.length} invalid row(s) before committing.`);
    const { error } = await db.from('library_books').insert(validRows);
    if (error) throw new Error('Library book import failed');
    await audit(db, user, 'import_library_books_committed', 'library_books', null, { count: validRows.length });
    return { ok: true, imported: validRows.length };
  }

  if (importType === 'fee_invoices') {
    requireUser(user, ['principal', 'accountant']);
    const students = await qRows(db.from('school_users').select('id,login_id,full_name').eq('school_id', user.school_id).eq('role', 'student').eq('active', true).limit(2000), 'fee import students');
    const byLogin = new Map(students.map(s => [String(s.login_id).toUpperCase(), s]));
    const byName = new Map(students.map(s => [String(s.full_name).toLowerCase(), s]));
    rows.forEach((r, idx) => {
      const key = String(r.student_login_id || r.login_id || '').trim().toUpperCase();
      const nameKey = String(r.student_name || '').trim().toLowerCase();
      const stu = byLogin.get(key) || byName.get(nameKey);
      const amount = Number(r.amount);
      const feeHead = String(r.fee_head || r.category || '').trim();
      const dueDate = String(r.due_date || '').trim();
      if (!stu) return errors.push({ row: idx + 1, field: 'student_login_id', message: 'Student not found by login ID or exact name.' });
      if (!feeHead) return errors.push({ row: idx + 1, field: 'fee_head', message: 'Fee head is required.' });
      if (!Number.isFinite(amount) || amount <= 0) return errors.push({ row: idx + 1, field: 'amount', message: 'Amount must be > 0.' });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return errors.push({ row: idx + 1, field: 'due_date', message: 'Due date must be YYYY-MM-DD.' });
      validRows.push({
        school_id: user.school_id, student_id: stu.id, invoice_no: randomId('ARX-FEE-', 6),
        academic_year: String(r.academic_year || `${new Date().getFullYear()}-${String(new Date().getFullYear() + 1).slice(-2)}`).slice(0, 30),
        fee_head: feeHead.slice(0, 100), amount: Math.round(amount * 100) / 100,
        discount_amount: Math.max(0, Math.min(amount, Number(r.discount || 0) || 0)),
        due_date: dueDate, notes: String(r.notes || '').slice(0, 500), created_by: user.id
      });
    });
    if (!commit) return { ok: true, total: rows.length, validCount: validRows.length, errorCount: errors.length, errors, preview: validRows.slice(0, 20) };
    if (errors.length) fail(400, `Fix ${errors.length} invalid row(s) before committing.`);
    const { error } = await db.from('fee_invoices').insert(validRows);
    if (error) throw new Error('Fee invoice import failed');
    await audit(db, user, 'import_fees_committed', 'fee_invoices', null, { count: validRows.length });
    return { ok: true, imported: validRows.length };
  }

  if (importType === 'parents') {
    requireUser(user, ['principal']);
    const [students, existingEmails] = await Promise.all([
      qRows(db.from('school_users').select('id,login_id,full_name').eq('school_id', user.school_id).eq('role', 'student').eq('active', true).limit(2000), 'parent imp students'),
      qRows(db.from('school_users').select('email').eq('school_id', user.school_id).not('email', 'is', null).limit(2000), 'parent imp emails')
    ]);
    const byLogin = new Map(students.map(s => [String(s.login_id).toUpperCase(), s]));
    const emailSet = new Set(existingEmails.map(x => String(x.email || '').toLowerCase()));
    rows.forEach((r, idx) => {
      const name = String(r.full_name || r.parent_name || r.name || '').trim();
      const stuLogin = String(r.student_login_id || r.login_id || '').trim().toUpperCase();
      const email = String(r.email || '').trim().toLowerCase();
      const stu = byLogin.get(stuLogin);
      if (name.length < 2) return errors.push({ row: idx + 1, field: 'full_name', message: 'Parent full name is required (min 2 chars).' });
      if (!stu) return errors.push({ row: idx + 1, field: 'student_login_id', message: `Student login ID "${stuLogin || '—'}" not found.` });
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return errors.push({ row: idx + 1, field: 'email', message: 'Invalid email format.' });
      if (email && (emailSet.has(email) || seenKeys.has(email))) return errors.push({ row: idx + 1, field: 'email', message: `Email "${email}" is already in use.` });
      if (email) seenKeys.add(email);
      validRows.push({ full_name: name.slice(0, 120), email: email || null, student_id: stu.id, student_name: stu.full_name });
    });
    if (!commit) return { ok: true, total: rows.length, validCount: validRows.length, errorCount: errors.length, errors, preview: validRows.slice(0, 20) };
    if (errors.length) fail(400, `Fix ${errors.length} invalid or duplicate row(s) before committing.`);
    const prepared = [];
    const created = [];
    for (const r of validRows) {
      const loginId = randomId('ARX-PAR-', 6);
      const password = randomPassword(18);
      const h = await hashPassword(password);
      prepared.push({ ...r, loginId, password, password_salt: h.password_salt, password_hash: h.password_hash });
      created.push({ fullName: r.full_name, className: `Parent of ${r.student_name}`, loginId, password });
    }
    let committedViaRpc = false;
    if (typeof db.rpc === 'function') {
      const { data: rpcRes, error: rpcErr } = await db.rpc('import_parents_atomic', {
        p_school_id: user.school_id,
        p_parents: prepared.map(p => ({
          login_id: p.loginId, full_name: p.full_name, email: p.email,
          password_salt: p.password_salt, password_hash: p.password_hash, student_id: p.student_id
        }))
      });
      if (!rpcErr && rpcRes?.ok === true) {
        committedViaRpc = true;
      } else if (rpcErr && !isMissingRpcError(rpcErr)) {
        if (rpcErr.code === '23505') fail(409, 'Parent email or login conflict. No parents were imported.');
        throw new Error('Atomic parent import failed. No parents were imported.');
      }
    }
    if (!committedViaRpc) {
      const { data: insertedParents, error: ue } = await db.from('school_users').insert(prepared.map(p => ({
        school_id: user.school_id, role: 'parent', login_id: p.loginId, email: p.email, full_name: p.full_name,
        password_salt: p.password_salt, password_hash: p.password_hash, active: true
      }))).select('id,login_id');
      if (ue || !insertedParents || insertedParents.length !== prepared.length) {
        if (insertedParents?.length) {
          await db.from('school_users').delete().eq('school_id', user.school_id).in('id', insertedParents.map(x => x.id));
        }
        if (ue?.code === '23505') fail(409, 'Parent email or login conflict. No parents were imported.');
        throw new Error('Parent account batch insert failed. No parents were imported.');
      }
      const idByLogin = new Map(insertedParents.map(u => [u.login_id, u.id]));
      const linkRows = prepared.map(p => ({ school_id: user.school_id, parent_id: idByLogin.get(p.loginId), student_id: p.student_id }));
      const { error: le } = await db.from('parent_student_links').insert(linkRows);
      if (le) {
        // Roll back ALL created parent accounts so no orphan parents remain
        await db.from('parent_student_links').delete().eq('school_id', user.school_id).in('parent_id', insertedParents.map(x => x.id));
        await db.from('school_users').delete().eq('school_id', user.school_id).in('id', insertedParents.map(x => x.id));
        throw new Error('Parent-student link insert failed. All changes were rolled back.');
      }
    }
    await audit(db, user, 'import_parents_committed', 'school_user', null, { count: created.length });
    return { ok: true, imported: created.length, credentials: created };
  }

  if (importType === 'attendance') {
    requireUser(user, ['principal', 'teacher']);
    const allowedClasses = user.role === 'teacher' ? new Set(await teacherClassIds(db, user)) : null;
    const [students, profiles] = await Promise.all([
      qRows(db.from('school_users').select('id,login_id,full_name').eq('school_id', user.school_id).eq('role', 'student').eq('active', true).limit(2000), 'att imp students'),
      qRows(db.from('student_profiles').select('user_id,class_id').eq('school_id', user.school_id).limit(2000), 'att imp profiles')
    ]);
    const byLogin = new Map(students.map(s => [String(s.login_id).toUpperCase(), s]));
    const classByStu = new Map(profiles.map(p => [p.user_id, p.class_id]));
    const validSt = new Set(['present', 'absent', 'late', 'excused']);
    rows.forEach((r, idx) => {
      const stuLogin = String(r.student_login_id || r.login_id || '').trim().toUpperCase();
      const dateStr = String(r.attendance_date || r.date || '').trim();
      const status = String(r.status || '').trim().toLowerCase();
      const stu = byLogin.get(stuLogin);
      const cid = stu ? classByStu.get(stu.id) : null;
      if (!stu || !cid) return errors.push({ row: idx + 1, field: 'student_login_id', message: `Active student "${stuLogin || '—'}" not found.` });
      if (allowedClasses && !allowedClasses.has(cid)) return errors.push({ row: idx + 1, field: 'student_login_id', message: 'Student is outside your assigned classes.' });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return errors.push({ row: idx + 1, field: 'attendance_date', message: 'Date must be YYYY-MM-DD.' });
      if (!validSt.has(status)) return errors.push({ row: idx + 1, field: 'status', message: 'Status must be present, absent, late, or excused.' });
      const key = `${stu.id}|${dateStr}`;
      if (seenKeys.has(key)) return errors.push({ row: idx + 1, field: 'attendance_date', message: 'Duplicate student+date row in upload.' });
      seenKeys.add(key);
      validRows.push({ school_id: user.school_id, class_id: cid, student_id: stu.id, attendance_date: dateStr, status, remarks: String(r.remarks || '').trim().slice(0, 500), marked_by: user.id });
    });
    if (!commit) return { ok: true, total: rows.length, validCount: validRows.length, errorCount: errors.length, errors, preview: validRows.slice(0, 20) };
    if (errors.length) fail(400, `Fix ${errors.length} invalid or duplicate row(s) before committing.`);
    const { error } = await db.from('attendance').upsert(validRows, { onConflict: 'student_id,attendance_date' });
    if (error) throw new Error('Attendance import failed');
    await audit(db, user, 'import_attendance_committed', 'attendance', null, { count: validRows.length });
    return { ok: true, imported: validRows.length };
  }

  if (importType === 'marks') {
    requireUser(user, ['principal', 'teacher']);
    const [allowedClasses, teacherAuthSubj, students, profiles, assessments] = await Promise.all([
      user.role === 'teacher' ? teacherClassIds(db, user).then(ids => new Set(ids)) : Promise.resolve(null),
      user.role === 'teacher' ? teacherAuthorizedSubjects(db, user) : Promise.resolve(null),
      qRows(db.from('school_users').select('id,login_id,full_name').eq('school_id', user.school_id).eq('role', 'student').eq('active', true).limit(2000), 'marks imp students'),
      qRows(db.from('student_profiles').select('user_id,class_id').eq('school_id', user.school_id).limit(2000), 'marks imp profiles'),
      qRows(db.from('assessments').select('*').eq('school_id', user.school_id).limit(500), 'marks imp assessments')
    ]);
    const byLogin = new Map(students.map(s => [String(s.login_id).toUpperCase(), s]));
    const classByStu = new Map(profiles.map(p => [p.user_id, p.class_id]));
    const assById = new Map(assessments.map(a => [a.id, a]));
    const assByTitleClass = new Map(assessments.map(a => [`${a.class_id}|${String(assessmentTitleOf(a)).trim().toLowerCase()}`, a]));
    rows.forEach((r, idx) => {
      const stuLogin = String(r.student_login_id || r.login_id || '').trim().toUpperCase();
      const stu = byLogin.get(stuLogin);
      const cid = stu ? classByStu.get(stu.id) : null;
      if (!stu || !cid) return errors.push({ row: idx + 1, field: 'student_login_id', message: `Active student "${stuLogin || '—'}" not found.` });
      if (allowedClasses && !allowedClasses.has(cid)) return errors.push({ row: idx + 1, field: 'student_login_id', message: 'Student is outside your assigned classes.' });
      const rawAss = String(r.assessment_id || r.assessment_title || r.assessment || '').trim();
      const ass = assById.get(rawAss) || assByTitleClass.get(`${cid}|${rawAss.toLowerCase()}`);
      if (!ass || ass.class_id !== cid) return errors.push({ row: idx + 1, field: 'assessment_title', message: `Assessment "${rawAss || '—'}" not found for student's class.` });
      // Strictly validate teacher-to-class-to-subject assignment for every imported mark row
      if (teacherAuthSubj && (!ass.subject_id || !teacherAuthSubj.classSubjectPairs.has(`${ass.class_id}:${ass.subject_id}`))) {
        return errors.push({ row: idx + 1, field: 'assessment_title', message: `You are not authorised for "${assessmentTitleOf(ass)}"'s subject.` });
      }
      const m = Number(r.marks ?? r.marks_obtained ?? r.obtained_marks);
      const maxM = assessmentMaxMarksOf(ass);
      if (!Number.isFinite(m) || m < 0 || m > maxM) return errors.push({ row: idx + 1, field: 'marks', message: `Marks must be between 0 and ${maxM}.` });
      const key = `${stu.id}|${ass.id}`;
      if (seenKeys.has(key)) return errors.push({ row: idx + 1, field: 'marks', message: 'Duplicate student+assessment row in upload.' });
      seenKeys.add(key);
      validRows.push({
        school_id: user.school_id, class_id: cid, assessment_id: ass.id, student_id: stu.id,
        obtained_marks: Math.round(m * 100) / 100, recorded_by: user.id, is_published: true, published_at: new Date().toISOString()
      });
    });
    if (!commit) return { ok: true, total: rows.length, validCount: validRows.length, errorCount: errors.length, errors, preview: validRows.slice(0, 20) };
    if (errors.length) fail(400, `Fix ${errors.length} invalid or duplicate row(s) before committing.`);
    let { error } = await db.from('assessment_scores').upsert(validRows, { onConflict: 'assessment_id,student_id' });
    if (error && (String(error.code || '') === '42703' || String(error.message || '').toLowerCase().includes('column'))) {
      const compatRows = validRows.map(({ is_published, published_at, ...rest }) => rest);
      const retry = await db.from('assessment_scores').upsert(compatRows, { onConflict: 'assessment_id,student_id' });
      error = retry.error;
    }
    if (error) throw new Error('Marks import failed');
    await audit(db, user, 'import_marks_committed', 'assessment_scores', null, { count: validRows.length });
    return { ok: true, imported: validRows.length };
  }

  fail(400, 'Unsupported import type. Choose students, parents, staff, attendance, marks, library_books, or fee_invoices.');
}

// ============================================================
// 12. UNIFIED SCHOOL CALENDAR (Section 9.1)
// ============================================================
async function unifiedCalendar(db, user, body) {
  const month = textField(body.month || todayIso().slice(0, 7), 'Month', 7, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) fail(400, 'Month must be YYYY-MM.');
  const start = `${month}-01`;
  const [y, m] = month.split('-').map(Number);
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);

  const isFamily = user.role === 'student' || user.role === 'parent';
  const linkedIds = isFamily ? await linkedStudentIds(db, user) : [];
  const tClassIds = user.role === 'teacher' ? await teacherClassIds(db, user) : null;
  let familyClassIds = [];
  if (isFamily && linkedIds.length) {
    const profs = await qRows(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).in('user_id', linkedIds).limit(50), 'cal child classes');
    familyClassIds = [...new Set(profs.map(p => p.class_id).filter(Boolean))];
  }

  const [modRows, assessments, fees] = await Promise.all([
    qRowsOptional(db.from('school_module_records').select('id,module_key,title,data,status,class_id,student_id')
      .eq('school_id', user.school_id).neq('status', 'archived')
      .in('module_key', ['calendar', 'holidays', 'events', 'homework', 'leave', 'announcements']).limit(400), 'cal modules'),
    qRows(db.from('assessments').select('*').eq('school_id', user.school_id).gte('assessment_date', start).lte('assessment_date', end).limit(200), 'cal assessments'),
    ['principal', 'accountant', 'student', 'parent'].includes(user.role)
      ? qRowsOptional(db.from('fee_invoices').select('id,invoice_no,fee_head,due_date,student_id,status').eq('school_id', user.school_id).gte('due_date', start).lte('due_date', end).neq('status', 'paid').limit(200), 'cal fees')
      : Promise.resolve([])
  ]);

  const visCtx = { familyClassIds, teacherClassIds: tClassIds || [], linkedStudentIds: linkedIds };
  const items = [];
  for (const r of modRows) {
    const d = r.data || {};
    if (r.module_key === 'calendar' && d.event_date >= start && d.event_date <= end) {
      if (!canRoleViewCalendarRecord(user, r, visCtx)) continue;
      items.push({ id: r.id, date: d.event_date, endDate: d.event_date, type: d.event_type || 'event', audience: d.audience || 'whole_school', title: r.title, detail: d.description || '', time: d.start_time || '' });
    } else if (r.module_key === 'holidays' && d.start_date <= end && (d.end_date || d.start_date) >= start) {
      if (!canRoleViewCalendarRecord(user, r, visCtx)) continue;
      items.push({ id: r.id, date: d.start_date, endDate: d.end_date || d.start_date, type: 'holiday', title: r.title, detail: d.notes || '' });
    } else if (r.module_key === 'events' && d.start_date >= start && d.start_date <= end && d.status !== 'cancelled') {
      if (!canRoleViewCalendarRecord(user, r, visCtx)) continue;
      items.push({ id: r.id, date: d.start_date, endDate: d.end_date || d.start_date, type: 'event', title: r.title, detail: d.venue ? `Venue: ${d.venue}` : '' });
    } else if (r.module_key === 'homework' && d.due_date >= start && d.due_date <= end && d.status !== 'draft') {
      if (isFamily && !familyClassIds.includes(r.class_id)) continue;
      if (tClassIds && !tClassIds.includes(r.class_id)) continue;
      items.push({ id: r.id, date: d.due_date, endDate: d.due_date, type: 'homework', title: `Homework due: ${r.title}`, detail: d.subject || '' });
    } else if (r.module_key === 'leave' && ['principal', 'hr_manager', 'teacher'].includes(user.role) && d.status === 'approved' && d.start_date <= end && d.end_date >= start) {
      items.push({ id: r.id, date: d.start_date, endDate: d.end_date, type: 'leave', title: `Staff leave: ${r.title}`, detail: d.leave_type || '' });
    }
  }
  for (const a of assessments) {
    if (isFamily && !familyClassIds.includes(a.class_id)) continue;
    if (tClassIds && !tClassIds.includes(a.class_id)) continue;
    const maxM = assessmentMaxMarksOf(a);
    items.push({ id: a.id, date: a.assessment_date, endDate: a.assessment_date, type: 'exam', title: assessmentTitleOf(a), detail: maxM ? `Max marks: ${maxM}` : '' });
  }
  for (const f of fees) {
    if (isFamily && !linkedIds.includes(f.student_id)) continue;
    items.push({ id: f.id, date: f.due_date, endDate: f.due_date, type: 'fee', title: `Fee due: ${f.fee_head}`, detail: f.invoice_no });
  }
  items.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return { ok: true, month, items };
}

// ============================================================
// 13. SMART REMINDERS ENGINE (Section 9.2 — Idempotent!)
// ============================================================
async function runSmartReminders(db, user) {
  requireUser(user, ['principal', 'hr_manager', 'accountant', 'librarian', 'transport_manager']);
  await rateLimit(`reminders:${user.school_id}`, 10, 300);
  return await runSmartRemindersForSchool(db, user.school_id, user);
}

// ============================================================
// 14. CERTIFICATE AUTO-NUMBER + INVENTORY STOCK MOVEMENT + ACTIVITY + BACKUP
// ============================================================
const certSeqMemoryFloor = new Map();

async function certificateNextNumber(db, user, body = {}) {
  requireUser(user, ['principal', 'admissions_officer']);
  const year = new Date().getFullYear();
  const keepNumber = typeof body.keepNumber === 'string' && body.keepNumber.trim().length >= 3
    ? body.keepNumber.trim().slice(0, 100)
    : null;

  let certificateNumber = keepNumber;

  if (!certificateNumber) {
    let nextSeqNum = null;

    // 1. Prefer atomic Postgres sequence RPC (`next_certificate_number`) — never throw 500 on schema/RPC errors
    if (typeof db.rpc === 'function') {
      try {
        const { data: rpcRes, error: rpcErr } = await db.rpc('next_certificate_number', {
          p_school_id: user.school_id,
          p_year: year
        });
        if (!rpcErr && rpcRes != null) {
          const val = typeof rpcRes === 'object' ? (rpcRes.next_value ?? rpcRes.seq) : rpcRes;
          if (Number.isInteger(Number(val)) && Number(val) > 0) nextSeqNum = Number(val);
        } else if (rpcErr) {
          console.warn('[ArixSchool v2] next_certificate_number RPC unavailable, falling back:', rpcErr.code || rpcErr.message);
        }
      } catch (err) {
        console.warn('[ArixSchool v2] next_certificate_number RPC threw, falling back:', err && err.message ? err.message : 'rpc_error');
      }
    }

    // 2. Optimistic-concurrency atomic counter fallback using deterministic PK + version-guarded school_module_records
    if (nextSeqNum === null) {
      const seqTitle = `CERT-${year}`;
      const h = crypto.createHash('sha256').update(`cert-seq:${user.school_id}:${year}`).digest('hex');
      const seqRowId = `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
      let seqTableUsable = true;

      for (let attempt = 0; attempt < 16 && seqTableUsable; attempt++) {
        try {
          const { data: seqRow, error: sErr } = await db.from('school_module_records')
            .select('id,data,version')
            .eq('school_id', user.school_id)
            .eq('module_key', 'certificate_sequences')
            .eq('id', seqRowId)
            .maybeSingle();

          if (sErr) {
            seqTableUsable = false;
            break;
          }

          if (seqRow) {
            const curVal = Number(unpackModuleData(seqRow.data)?.last_value || 0);
            const nextVal = Math.max(1, curVal + 1);
            const { data: updated, error: uErr } = await db.from('school_module_records').update({
              data: { year, last_value: nextVal },
              updated_by: user.id,
              updated_at: new Date().toISOString(),
              version: (seqRow.version || 1) + 1
            }).eq('id', seqRow.id).eq('school_id', user.school_id).eq('version', seqRow.version).select('id,version').maybeSingle();
            if (uErr) {
              seqTableUsable = false;
              break;
            }
            if (updated) {
              nextSeqNum = nextVal;
              break;
            }
            // Version conflict — retry immediately
          } else {
            // Initialize from max existing certificate number for this year
            const existingCerts = await qRowsOptional(
              db.from('school_module_records').select('data').eq('school_id', user.school_id).eq('module_key', 'certificates').limit(2000),
              'cert max scan'
            );
            const re = new RegExp(`^CERT-${year}-(\\d+)$`);
            let maxNum = 0;
            for (const c of existingCerts) {
              const m = String(unpackModuleData(c.data)?.certificate_number || '').match(re);
              if (m) maxNum = Math.max(maxNum, Number(m[1]));
            }
            const initialVal = Math.max(maxNum, existingCerts.length) + 1;
            const { data: inserted, error: iErr } = await db.from('school_module_records').insert({
              id: seqRowId,
              school_id: user.school_id,
              module_key: 'certificate_sequences',
              title: seqTitle,
              data: { year, last_value: initialVal },
              status: 'active',
              version: 1,
              created_by: user.id,
              updated_by: user.id
            }).select('id').maybeSingle();
            if (!iErr && inserted) {
              nextSeqNum = initialVal;
              break;
            }
            if (iErr && iErr.code !== '23505') {
              // e.g. CHECK constraint 23514 on module_key or missing version column -> fall through cleanly
              seqTableUsable = false;
              break;
            }
          }
        } catch {
          seqTableUsable = false;
          break;
        }
      }
    }

    // 3. Resilient scan + per-school monotonic in-memory floor fallback (NEVER throws 500, zero duplicates concurrently)
    if (nextSeqNum === null) {
      const existingCerts = await qRowsOptional(
        db.from('school_module_records').select('data').eq('school_id', user.school_id).eq('module_key', 'certificates').limit(2000),
        'cert fallback scan'
      );
      const re = new RegExp(`^CERT-${year}-(\\d+)$`);
      let maxNum = 0;
      for (const c of existingCerts) {
        const m = String(unpackModuleData(c.data)?.certificate_number || '').match(re);
        if (m) maxNum = Math.max(maxNum, Number(m[1]));
      }
      const memKey = `${user.school_id}:${year}`;
      const prevFloor = certSeqMemoryFloor.get(memKey) || 0;
      nextSeqNum = Math.max(maxNum, existingCerts.length, prevFloor) + 1;
      certSeqMemoryFloor.set(memKey, nextSeqNum);
      if (certSeqMemoryFloor.size > 500) certSeqMemoryFloor.clear();
    } else {
      const memKey = `${user.school_id}:${year}`;
      const prevFloor = certSeqMemoryFloor.get(memKey) || 0;
      if (nextSeqNum > prevFloor) certSeqMemoryFloor.set(memKey, nextSeqNum);
    }

    const seq = String(nextSeqNum).padStart(4, '0');
    certificateNumber = `CERT-${year}-${seq}`;
  }

  let studentInfo = null;
  if (body.studentId && validUuid(body.studentId)) {
    try {
      const [stu, rawProf, school] = await Promise.all([
        qOneOptional(db.from('school_users').select('id,full_name,login_id').eq('id', body.studentId).eq('school_id', user.school_id).maybeSingle(), 'cert stu'),
        qOneOptional(db.from('student_profiles').select('class_id,roll_no,date_of_birth,house').eq('user_id', body.studentId).eq('school_id', user.school_id).maybeSingle(), 'cert prof'),
        qOneOptional(db.from('schools').select('name,school_code').eq('id', user.school_id).maybeSingle(), 'cert school')
      ]);
      const prof = rawProf || await qOneOptional(
        db.from('student_profiles').select('class_id,roll_no').eq('user_id', body.studentId).eq('school_id', user.school_id).maybeSingle(),
        'cert prof minimal'
      );
      const cls = prof?.class_id
        ? await qOneOptional(db.from('school_classes').select('name,section').eq('id', prof.class_id).eq('school_id', user.school_id).maybeSingle(), 'cert cls')
        : null;
      if (stu) {
        let verificationCode = '';
        try { verificationCode = transcriptSignature(`${user.school_id}:${stu.id}:${certificateNumber}`); } catch {}
        studentInfo = {
          fullName: stu.full_name,
          loginId: stu.login_id,
          rollNo: prof?.roll_no || '',
          dateOfBirth: prof?.date_of_birth || '',
          className: classNameOf(cls),
          schoolName: school?.name || 'ArixSchool',
          schoolCode: school?.school_code || '',
          verificationCode
        };
      }
    } catch (err) {
      console.warn('[ArixSchool v2] cert studentInfo lookup fallback:', err && err.message ? err.message : 'lookup_error');
    }
  }
  return { ok: true, certificateNumber, issueDate: todayIso(), studentInfo };
}

async function inventoryAdjustStock(db, user, body) {
  requireUser(user, ['principal', 'librarian', 'staff']);
  const itemId = textField(body.itemId, 'Inventory item', 36, 36);
  if (!validUuid(itemId)) fail(400, 'Choose a valid inventory item.');
  const movementType = textField(body.movementType, 'Movement type', 3, 30);
  if (!['received', 'issued', 'returned', 'damaged', 'adjustment'].includes(movementType)) fail(400, 'Invalid stock movement type.');
  const qty = Number(body.quantity);
  if (!Number.isFinite(qty) || qty <= 0 || qty > 1000000) fail(400, 'Quantity must be greater than zero.');
  const counterparty = body.counterparty ? textField(body.counterparty, 'Supplier / recipient', 0, 180) : '';
  const notes = body.notes ? textField(body.notes, 'Notes', 0, 1000) : '';
  const expectedVersion = body.expectedVersion !== undefined && body.expectedVersion !== null ? Number(body.expectedVersion) : null;

  const item = await qOne(db.from('school_module_records').select('*').eq('id', itemId).eq('school_id', user.school_id).eq('module_key', 'inventory').maybeSingle(), 'inv item');
  if (!item) fail(404, 'Inventory item not found.');
  if (expectedVersion !== null && Number.isFinite(expectedVersion) && item.version !== expectedVersion) {
    fail(409, 'This inventory item was modified by another user. Refresh and try again.');
  }

  const currentQty = Number(item.data?.quantity || 0);
  const delta = ['received', 'returned'].includes(movementType) ? qty : -qty;
  const newQty = currentQty + delta;

  // NEVER silently clamp stock below zero!
  if (newQty < 0) {
    fail(400, `Insufficient stock: current quantity is ${currentQty}, cannot deduct ${qty}.`);
  }

  // 1. Prefer atomic transactional Postgres RPC when provisioned
  if (typeof db.rpc === 'function') {
    const { data: rpcRes, error: rpcErr } = await db.rpc('inventory_adjust_stock_atomic', {
      p_school_id: user.school_id,
      p_actor_id: user.id,
      p_actor_name: user.full_name,
      p_item_id: itemId,
      p_expected_version: item.version,
      p_movement_type: movementType,
      p_delta: delta,
      p_counterparty: counterparty,
      p_notes: notes
    });
    if (!rpcErr && rpcRes?.ok) {
      await audit(db, user, 'inventory_stock_adjusted', 'inventory', itemId, { movementType, delta, balanceAfter: rpcRes.new_quantity, transactional: true });
      return { ok: true, itemId, previousQuantity: rpcRes.previous_quantity, newQuantity: rpcRes.new_quantity, version: rpcRes.version };
    }
    if (rpcErr && !isMissingRpcError(rpcErr)) {
      throw new Error('Atomic stock update failed.');
    }
    if (rpcRes && rpcRes.ok === false) {
      if (rpcRes.error === 'insufficient_stock') fail(400, `Insufficient stock: current quantity is ${rpcRes.current_quantity ?? currentQty}.`);
      if (rpcRes.error === 'version_conflict') fail(409, 'Inventory stock was modified concurrently by another user. Refresh and try again.');
      fail(400, 'Stock update could not be completed.');
    }
  }

  // 2. Optimistic-concurrency guarded update + movement insert with rollback
  const updatedData = { ...(item.data || {}), quantity: newQty };
  const nextVersion = (item.version || 1) + 1;
  const { data: updated, error: uErr } = await db.from('school_module_records').update({
    data: updatedData, updated_by: user.id, updated_at: new Date().toISOString(), version: nextVersion
  }).eq('id', itemId).eq('school_id', user.school_id).eq('version', item.version).select('id,version').maybeSingle();
  if (uErr) throw new Error('Stock update failed.');
  if (!updated) {
    fail(409, 'Inventory stock was modified concurrently by another user. Refresh and try again.');
  }

  const { error: movErr } = await db.from('school_module_records').insert({
    school_id: user.school_id, module_key: 'inventory_movements',
    title: `${movementType.toUpperCase()}: ${item.title} (${delta > 0 ? '+' : ''}${delta})`,
    data: { item_id: itemId, item_name: item.title, movement_type: movementType, quantity_delta: delta, balance_after: newQty, actor_name: user.full_name, counterparty, notes },
    status: 'active', created_by: user.id, updated_by: user.id
  });
  if (movErr) {
    // Compensate: restore previous quantity so inventory and movement history never diverge
    await db.from('school_module_records').update({
      data: item.data, updated_by: user.id, updated_at: new Date().toISOString(), version: nextVersion + 1
    }).eq('id', itemId).eq('school_id', user.school_id).eq('version', nextVersion);
    throw new Error('Inventory movement history insert failed. Stock change was rolled back.');
  }

  await audit(db, user, 'inventory_stock_adjusted', 'inventory', itemId, { movementType, delta, balanceAfter: newQty, version: updated.version });
  return { ok: true, itemId, previousQuantity: currentQty, newQuantity: newQty, version: updated.version };
}

async function activityHistory(db, user, body) {
  requireUser(user, ['principal', 'hr_manager', 'accountant']);
  const limit = Math.min(100, Math.max(1, Number.parseInt(body.limit, 10) || 40));
  const hotRows = await qRowsOptional(
    db.from('audit_events').select('id,actor_user_id,action,entity_type,entity_id,metadata,created_at')
      .eq('school_id', user.school_id).order('created_at', { ascending: false }).limit(limit),
    'activity history'
  );
  const rows = await readAuditEventsMerged(db, user.school_id, hotRows, { limit });
  const actorIds = [...new Set(rows.map(r => r.actor_user_id).filter(Boolean))];
  const actors = actorIds.length ? await qRows(db.from('school_users').select('id,full_name,role').eq('school_id', user.school_id).in('id', actorIds).limit(100), 'audit actors') : [];
  const aMap = new Map(actors.map(a => [a.id, a]));
  return {
    ok: true,
    events: rows.map(r => ({
      id: r.id, action: r.action, entityType: r.entity_type, createdAt: r.created_at,
      actorName: aMap.get(r.actor_user_id)?.full_name || 'System',
      actorRole: aMap.get(r.actor_user_id)?.role || '',
      metadata: r.metadata || {}
    }))
  };
}

const BACKUP_REQUIRED_DATASETS = [
  'classes', 'subjects', 'users', 'profiles',
  'teacherAssignments', 'teacherEditPermissions', 'parentLinks',
  'assessments', 'assessmentScores', 'attendance', 'periodAttendance',
  'studentRemarks', 'feeInvoices', 'feePayments',
  'libraryBooks', 'libraryLoans', 'moduleRecords', 'notifications', 'auditEvents'
];

async function exportSchoolBackup(db, user) {
  requireUser(user, ['principal']);
  await rateLimit(`backup:${user.id}`, 5, 3600);
  const sid = user.school_id;
  const [
    school, classes, subjects, users, profiles,
    teacherAssignments, teacherEditPermissions, parentLinks,
    assessments, assessmentScores, attendance, periodAttendance,
    studentRemarks, feeInvoices, feePayments,
    libraryBooks, libraryLoans, moduleRecords, notifications, auditEvents
  ] = await Promise.all([
    qOne(db.from('schools').select('id,name,school_code,created_at').eq('id', sid).single(), 'bk school'),
    fetchAllSchoolRows(db, 'school_classes', 'id,school_id,name,section,created_at', sid, 'bk classes'),
    fetchAllSchoolRows(db, 'school_subjects', 'id,school_id,name,class_id,teacher_id', sid, 'bk subjects'),
    // Strictly omit password_hash & password_salt!
    fetchAllSchoolRows(db, 'school_users', 'id,school_id,role,login_id,email,full_name,active,created_at', sid, 'bk users'),
    fetchAllSchoolRows(db, 'student_profiles', 'user_id,school_id,class_id,roll_no,house,date_of_birth,mobile,address', sid, 'bk profiles'),
    fetchAllSchoolRows(db, 'teacher_class_assignments', 'id,school_id,teacher_id,class_id', sid, 'bk teacher assignments'),
    fetchAllSchoolRows(db, 'teacher_edit_permissions', 'id,school_id,teacher_id,class_id,can_edit', sid, 'bk teacher edit perms'),
    fetchAllSchoolRows(db, 'parent_student_links', 'id,school_id,parent_id,student_id', sid, 'bk parent links'),
    fetchAllSchoolRows(db, 'assessments', '*', sid, 'bk assessments'),
    fetchAllSchoolRows(db, 'assessment_scores', '*', sid, 'bk assessment scores').then(hot => readAssessmentScoresMerged(db, sid, hot, { limit: 100000 })),
    fetchAllSchoolRows(db, 'attendance', '*', sid, 'bk attendance').then(hot => readAttendanceMerged(db, sid, hot, { isPeriod: false, limit: 200000 })),
    fetchAllSchoolRows(db, 'period_attendance', '*', sid, 'bk period attendance').then(hot => readAttendanceMerged(db, sid, hot, { isPeriod: true, limit: 200000 })),
    fetchAllSchoolRows(db, 'student_remarks', '*', sid, 'bk student remarks').then(hot => readStudentRemarksMerged(db, sid, hot, { limit: 100000 })),
    fetchAllSchoolRows(db, 'fee_invoices', '*', sid, 'bk fee invoices'),
    fetchAllSchoolRows(db, 'fee_payments', '*', sid, 'bk fee payments'),
    fetchAllSchoolRows(db, 'library_books', '*', sid, 'bk library books'),
    fetchAllSchoolRows(db, 'library_loans', '*', sid, 'bk library loans').then(hot => readLibraryLoansMerged(db, sid, hot, { limit: 100000 })),
    fetchAllSchoolRows(db, 'school_module_records', 'id,school_id,module_key,title,data,status,student_id,class_id,created_by,updated_by,version,created_at,updated_at', sid, 'bk modules').then(async hot => {
      const merged = [...hot];
      const seen = new Set(hot.map(r => r.id));
      for (const mk of COLD_BUNDLE_MODULES) {
        const allMk = await readModuleRecordsMerged(db, sid, mk, [], { limit: 100000 });
        for (const r of allMk) {
          if (r && r.id && !seen.has(r.id)) { seen.add(r.id); merged.push(r); }
        }
      }
      return merged;
    }),
    fetchAllSchoolRows(db, 'user_notifications', 'id,school_id,user_id,student_id,title,body,attendance_date,status,is_read,created_at', sid, 'bk notifications'),
    fetchAllSchoolRows(db, 'audit_events', 'id,school_id,actor_user_id,action,entity_type,entity_id,metadata,created_at', sid, 'bk audit events')
  ]);

  const payload = {
    exportedAt: new Date().toISOString(),
    schemaVersion: 'arixschool-2.1',
    school,
    classes,
    subjects,
    users,
    profiles,
    teacherAssignments,
    teacherEditPermissions,
    parentLinks,
    assessments,
    assessmentScores,
    attendance,
    periodAttendance,
    studentRemarks,
    feeInvoices,
    fees: feeInvoices, // backward-compatible alias
    feePayments,
    libraryBooks,
    books: libraryBooks, // backward-compatible alias
    libraryLoans,
    moduleRecords,
    notifications,
    auditEvents
  };
  const checksum = canonicalBackupChecksum(payload);
  const signature = transcriptSignature(`${sid}:${payload.exportedAt}:${checksum}`);

  await audit(db, user, 'school_backup_exported', 'school', sid, {
    schemaVersion: payload.schemaVersion,
    users: users.length,
    classes: classes.length,
    attendance: attendance.length,
    assessmentScores: assessmentScores.length,
    feePayments: feePayments.length,
    moduleRecords: moduleRecords.length,
    checksum
  });
  return { ok: true, ...payload, checksum, signature };
}

// ============================================================
// 15. CONTEXTUAL STUDENT UPDATE, FOLLOW-UP RESOLUTION & BACKUP VERIFY
// ============================================================
async function studentQuickUpdate(db, user, body) {
  requireUser(user, ['principal']);
  const studentId = textField(body.studentId, 'Student ID', 36, 36);
  if (!validUuid(studentId)) fail(400, 'Valid student ID is required.');
  const stu = await qOne(db.from('school_users').select('id,full_name,active').eq('id', studentId).eq('school_id', user.school_id).eq('role', 'student').maybeSingle(), 'quick update student');
  if (!stu) fail(404, 'Student not found.');

  const updates = {};
  if (body.classId !== undefined) {
    const cid = textField(body.classId, 'Class ID', 36, 36);
    if (!validUuid(cid)) fail(400, 'Choose a valid class.');
    const cls = await qOne(db.from('school_classes').select('id').eq('id', cid).eq('school_id', user.school_id).maybeSingle(), 'quick update class');
    if (!cls) fail(404, 'Class not found.');
    updates.class_id = cid;
  }
  if (body.rollNo !== undefined) {
    updates.roll_no = String(body.rollNo || '').trim().slice(0, 40) || null;
  }
  if (Object.keys(updates).length) {
    const { error } = await db.from('student_profiles').update(updates).eq('school_id', user.school_id).eq('user_id', studentId);
    if (error) throw new Error('Student profile update failed');
  }
  if (typeof body.active === 'boolean' && body.active !== stu.active) {
    const { error } = await db.from('school_users').update({ active: body.active }).eq('id', studentId).eq('school_id', user.school_id);
    if (error) throw new Error('Student status update failed');
    if (!body.active) await db.from('school_sessions').delete().eq('school_id', user.school_id).eq('user_id', studentId).catch(() => {});
  }
  await audit(db, user, 'student_quick_updated', 'student', studentId, { classChanged: Boolean(updates.class_id), rollUpdated: body.rollNo !== undefined, active: body.active });
  return { ok: true, studentId };
}

async function resolveFollowup(db, user, body) {
  requireUser(user, ['principal', 'teacher']);
  const id = textField(body.id, 'Follow-up ID', 36, 36);
  if (!validUuid(id)) fail(400, 'Valid follow-up ID is required.');
  const note = body.resolutionNote ? textField(body.resolutionNote, 'Resolution note', 0, 1000) : '';
  const row = await qOne(db.from('school_module_records').select('*').eq('id', id).eq('school_id', user.school_id).eq('module_key', 'student_followups').maybeSingle(), 'followup');
  if (!row) fail(404, 'Follow-up record not found.');
  if (user.role === 'teacher' && row.class_id) {
    const allowed = await teacherClassIds(db, user);
    if (!allowed.includes(row.class_id)) fail(403, 'Not authorised to resolve this follow-up.');
  }
  const data = { ...(row.data || {}), followup_status: 'resolved', resolved_by: user.full_name, resolved_at: new Date().toISOString() };
  if (note) data.resolution_note = note;
  const { error } = await db.from('school_module_records').update({
    data, status: 'resolved', updated_by: user.id, updated_at: new Date().toISOString(), version: row.version + 1
  }).eq('id', id).eq('school_id', user.school_id).eq('version', row.version);
  if (error) throw new Error('Follow-up update failed');
  await audit(db, user, 'followup_resolved', 'student_followups', id, { studentId: row.student_id });
  return { ok: true, id, status: 'resolved' };
}

function validateBackupObject(bk, schoolId) {
  const issues = [];
  if (!bk || typeof bk !== 'object') {
    return { valid: false, counts: {}, issues: ['Backup must be a valid JSON object.'] };
  }
  if (bk.schemaVersion !== 'arixschool-2.1') {
    issues.push(`Incomplete or unsupported schema version "${String(bk.schemaVersion || 'missing')}". Expected "arixschool-2.1" complete backup.`);
  }
  if (!bk.school || bk.school.id !== schoolId) {
    issues.push('Backup school ID does not match your current school.');
  }
  const counts = {};
  for (const k of BACKUP_REQUIRED_DATASETS) {
    if (!Array.isArray(bk[k])) {
      issues.push(`Missing or invalid "${k}" dataset array.`);
    } else {
      counts[k] = bk[k].length;
      const foreignRow = bk[k].find(r => r && r.school_id && r.school_id !== schoolId);
      if (foreignRow) issues.push(`Dataset "${k}" contains record(s) belonging to a different school.`);
    }
  }
  const hasSecrets = Array.isArray(bk.users) && bk.users.some(u => u && (u.password_hash || u.password_salt));
  if (hasSecrets) issues.push('Security warning: backup contains password hash fields.');

  if (bk.checksum) {
    const expectedChecksum = canonicalBackupChecksum(bk);
    if (bk.checksum !== expectedChecksum) {
      issues.push('Integrity checksum mismatch: backup file may be corrupted or tampered with.');
    }
  } else {
    issues.push('Missing backup integrity checksum.');
  }
  return { valid: issues.length === 0, counts, issues };
}

async function verifySchoolBackup(db, user, body) {
  requireUser(user, ['principal']);
  const bk = body.backup;
  if (!bk || typeof bk !== 'object') fail(400, 'Provide a valid backup JSON object.');
  const { valid, counts, issues } = validateBackupObject(bk, user.school_id);
  await audit(db, user, 'school_backup_verified', 'school', user.school_id, { valid, issueCount: issues.length, schemaVersion: bk.schemaVersion });
  return { ok: true, valid, schemaVersion: bk.schemaVersion || null, exportedAt: bk.exportedAt || null, schoolName: bk.school?.name || '', counts, issues };
}

async function restoreSchoolBackup(db, user, body) {
  requireUser(user, ['principal']);
  await rateLimit(`backup:restore:${user.id}`, 3, 3600, { tier: 'auth-login' });
  const bk = body.backup;
  const dryRun = body.dryRun === true;
  const { valid, counts, issues } = validateBackupObject(bk, user.school_id);
  if (!valid) {
    fail(400, `Backup validation failed: ${issues.join(' ')}`);
  }
  if (dryRun) {
    return { ok: true, dryRun: true, valid: true, schoolName: bk.school?.name || '', exportedAt: bk.exportedAt || null, counts };
  }
  if (body.confirmRestore !== true) {
    fail(400, 'Explicit confirmation (confirmRestore: true) is required to restore a school backup.');
  }

  const sid = user.school_id;
  const scopeRows = (arr) => (arr || []).map(r => ({ ...r, school_id: sid }));

  // 1. Prefer atomic transactional Postgres RPC when provisioned
  if (typeof db.rpc === 'function') {
    const { data: rpcRes, error: rpcErr } = await db.rpc('restore_school_backup_tx', {
      p_school_id: sid,
      p_actor_id: user.id,
      p_backup: bk
    });
    if (!rpcErr && rpcRes?.ok) {
      await audit(db, user, 'school_backup_restored', 'school', sid, { counts, transactional: true, exportedAt: bk.exportedAt || null });
      return { ok: true, restored: true, transactional: true, counts };
    }
    if (rpcErr && !isMissingRpcError(rpcErr)) {
      throw new Error('Transactional backup restore failed. No data was modified.');
    }
  }

  // 2. Foreign-key-ordered chunked upsert restore with strict school_id enforcement & error halting
  const restoredCounts = {};
  async function upsertChunked(table, rows, onConflict) {
    if (!rows.length) {
      restoredCounts[table] = 0;
      return;
    }
    const CHUNK = 200;
    let total = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      const { error } = await db.from(table).upsert(slice, { onConflict });
      if (error) {
        const code = String(error.code || '');
        if (code === '42P01' || code === 'PGRST205') return;
        console.error(`[ArixSchool Restore] ${table} failed:`, error.code || error.message);
        throw new Error(`Backup restore failed on table "${table}".`);
      }
      total += slice.length;
    }
    restoredCounts[table] = total;
  }

  // Step 1: Classes
  await upsertChunked('school_classes', scopeRows(bk.classes), 'id');

  // Step 2: Users (preserve existing password hashes; create locked random password for missing restored users; never deactivate current principal)
  const existingUsers = await fetchAllSchoolRows(db, 'school_users', 'id', sid, 'restore existing users');
  const existingUserIds = new Set(existingUsers.map(u => u.id));
  const toUpdateUsers = [];
  const toInsertUsers = [];
  for (const u of scopeRows(bk.users)) {
    const safeUser = {
      id: u.id,
      school_id: sid,
      role: u.role,
      login_id: u.login_id,
      email: u.email || null,
      full_name: u.full_name,
      active: u.id === user.id ? true : Boolean(u.active)
    };
    if (existingUserIds.has(u.id)) {
      toUpdateUsers.push(safeUser);
    } else {
      const lockedHash = await hashPassword(randomPassword(32));
      toInsertUsers.push({ ...safeUser, password_salt: lockedHash.password_salt, password_hash: lockedHash.password_hash });
    }
  }
  for (const u of toUpdateUsers) {
    const { error } = await db.from('school_users').update({
      role: u.role, login_id: u.login_id, email: u.email, full_name: u.full_name, active: u.active
    }).eq('id', u.id).eq('school_id', sid);
    if (error) throw new Error('Backup restore failed updating existing school users.');
  }
  if (toInsertUsers.length) {
    await upsertChunked('school_users', toInsertUsers, 'id');
  }
  restoredCounts.school_users = toUpdateUsers.length + toInsertUsers.length;

  // Step 3: Dependent operational tables in strict FK order
  await upsertChunked('school_subjects', scopeRows(bk.subjects), 'id');
  await upsertChunked('student_profiles', scopeRows(bk.profiles), 'user_id');
  await upsertChunked('teacher_class_assignments', scopeRows(bk.teacherAssignments), 'id');
  await upsertChunked('teacher_edit_permissions', scopeRows(bk.teacherEditPermissions), 'id');
  await upsertChunked('parent_student_links', scopeRows(bk.parentLinks), 'id');
  await upsertChunked('assessments', scopeRows(bk.assessments), 'id');
  await upsertChunked('assessment_scores', scopeRows(bk.assessmentScores), 'assessment_id,student_id');
  await upsertChunked('attendance', scopeRows(bk.attendance), 'student_id,attendance_date');
  await upsertChunked('period_attendance', scopeRows(bk.periodAttendance), 'school_id,student_id,attendance_date,period_label');
  await upsertChunked('student_remarks', scopeRows(bk.studentRemarks), 'id');
  await upsertChunked('fee_invoices', scopeRows(bk.feeInvoices), 'id');
  await upsertChunked('fee_payments', scopeRows(bk.feePayments), 'id');
  await upsertChunked('library_books', scopeRows(bk.libraryBooks), 'id');
  await upsertChunked('library_loans', scopeRows(bk.libraryLoans), 'id');
  await upsertChunked('school_module_records', scopeRows(bk.moduleRecords), 'id');
  await upsertChunked('user_notifications', scopeRows(bk.notifications), 'id');

  await audit(db, user, 'school_backup_restored', 'school', sid, {
    exportedAt: bk.exportedAt || null,
    restoredCounts,
    newUsersCreatedLocked: toInsertUsers.length
  });
  return {
    ok: true,
    restored: true,
    transactional: false,
    restoredCounts,
    newUsersRequiringPasswordReset: toInsertUsers.length
  };
}

async function importParseXlsx(user, body) {
  requireUser(user, ['principal', 'teacher', 'accountant', 'librarian']);
  const parsed = parseXlsxBase64(body.fileBase64, 250);
  if (!parsed.rows.length) fail(400, 'The Excel (.xlsx) file contains no data rows.');
  return { ok: true, sheetName: parsed.sheetName, headers: parsed.headers, rows: parsed.rows, count: parsed.rows.length };
}

const WRITE_ACTIONS = new Set([
  'approval_decide', 'enroll_applicant', 'rollover_execute', 'gradebook_save',
  'attendance_2_save', 'bulk_operation', 'import_commit', 'run_smart_reminders',
  'inventory_adjust_stock', 'student_quick_update', 'resolve_followup', 'restore_school_backup',
  'storage_optimize'
]);
const recentIdemKeys = new Map();

function checkIdempotency(userId, action, key) {
  if (!key || typeof key !== 'string') return;
  const clean = key.trim().slice(0, 80);
  if (!clean) return;
  const now = Date.now();
  if (recentIdemKeys.size > 500) {
    for (const [k, ts] of recentIdemKeys) if (now - ts > 60000) recentIdemKeys.delete(k);
  }
  while (recentIdemKeys.size >= 10000) {
    const oldest = recentIdemKeys.keys().next().value;
    if (oldest === undefined) break;
    recentIdemKeys.delete(oldest);
  }
  const fullKey = `${userId}:${action}:${clean}`;
  const prev = recentIdemKeys.get(fullKey);
  if (prev && now - prev < 30000) {
    fail(409, 'This request was just submitted. Please wait a moment to avoid duplicate entries.');
  }
  recentIdemKeys.set(fullKey, now);
}

// ============================================================
// MAIN ROUTER
// ============================================================
async function handle(req, res) {
  assertPost(req);
  assertOrigin(req);
  assertSecrets();
  const body = await parseBody(req);
  const db = getClient();
  const ip = clientIp(req);
  await rateLimit(`v2:req:ip:${ip}`, 3600, 60);
  const user = await getSessionUser(req, db);
  requireUser(user);
  await rateLimit(`v2:read:${user.id}`, 300, 60);
  const action = textField(body.action, 'Action', 1, 60);
  if (WRITE_ACTIONS.has(action)) {
    await rateLimit(`v2:write:${user.id}`, 120, 60);
    checkIdempotency(user.id, action, body._idemKey);
    v2ReadCache.invalidatePrefix(`${user.school_id}:`);
    await bumpSchoolReadEpoch(user.school_id);
  }

  if (action === 'today_dashboard') {
    const epoch = await getSchoolReadEpoch(user.school_id);
    const data = await v2ReadCache.getOrLoad(`${user.school_id}:e${epoch}:${user.id}:today_dashboard`, 5000, () => todayDashboard(db, user));
    return json(res, 200, data);
  }
  if (action === 'global_search') return json(res, 200, await globalSearch(db, user, body));
  if (action === 'student_profile_360') return json(res, 200, await studentProfile360(db, user, body));
  if (action === 'approvals_queue') return json(res, 200, await approvalsQueue(db, user));
  if (action === 'approval_decide') return json(res, 200, await approvalDecide(db, user, body));
  if (action === 'enroll_applicant') return json(res, 201, await enrollApplicant(db, user, body));
  if (action === 'setup_wizard_status') {
    const epoch = await getSchoolReadEpoch(user.school_id);
    const data = await v2ReadCache.getOrLoad(`${user.school_id}:e${epoch}:${user.id}:setup_wizard_status`, 5000, () => setupWizardStatus(db, user));
    return json(res, 200, data);
  }
  if (action === 'rollover_preview') return json(res, 200, await rolloverPreview(db, user, body));
  if (action === 'rollover_execute') return json(res, 200, await rolloverExecute(db, user, body));
  if (action === 'gradebook_load') return json(res, 200, await gradebookLoad(db, user, body));
  if (action === 'gradebook_save') return json(res, 200, await gradebookSave(db, user, body));
  if (action === 'attendance_2_load') return json(res, 200, await attendance2Load(db, user, body));
  if (action === 'attendance_2_save') return json(res, 200, await attendance2Save(db, user, body));
  if (action === 'attendance_2_monthly_report') return json(res, 200, await attendance2MonthlyReport(db, user, body));
  if (action === 'bulk_operation') return json(res, 200, await bulkOperation(db, user, body));
  if (action === 'import_parse_xlsx') return json(res, 200, await importParseXlsx(user, body));
  if (action === 'import_validate') return json(res, 200, await importValidateAndCommit(db, user, body, false));
  if (action === 'import_commit') return json(res, 201, await importValidateAndCommit(db, user, body, true));
  if (action === 'unified_calendar') return json(res, 200, await unifiedCalendar(db, user, body));
  if (action === 'run_smart_reminders') return json(res, 200, await runSmartReminders(db, user));
  if (action === 'certificate_next_number') return json(res, 200, await certificateNextNumber(db, user, body));
  if (action === 'inventory_adjust_stock') return json(res, 200, await inventoryAdjustStock(db, user, body));
  if (action === 'activity_history') return json(res, 200, await activityHistory(db, user, body));
  if (action === 'export_school_backup') return json(res, 200, await exportSchoolBackup(db, user));
  if (action === 'student_quick_update') return json(res, 200, await studentQuickUpdate(db, user, body));
  if (action === 'resolve_followup') return json(res, 200, await resolveFollowup(db, user, body));
  if (action === 'verify_school_backup') return json(res, 200, await verifySchoolBackup(db, user, body));
  if (action === 'restore_school_backup') return json(res, 200, await restoreSchoolBackup(db, user, body));
  if (action === 'storage_optimize') {
    requireUser(user, ['principal']);
    const result = await runStorageOptimizationForSchool(db, user.school_id, body || {});
    await audit(db, user, 'storage_optimized', 'school', user.school_id, {
      dailyPruned: result.dailyAttendance?.prunedRows || 0,
      periodPruned: result.periodAttendance?.prunedRows || 0,
      scoresPruned: result.assessmentScores?.prunedRows || 0,
      remarksPruned: result.studentRemarks?.prunedRows || 0,
      loansPruned: result.libraryLoans?.prunedRows || 0,
      coldModulesPruned: result.coldModules?.prunedRows || 0,
      notifsPruned: result.notifications?.deleted || 0,
      auditsPruned: result.auditEvents?.prunedEvents || 0
    });
    return json(res, 200, result);
  }
  if (action === 'storage_stats') {
    requireUser(user, ['principal']);
    return json(res, 200, await estimateSchoolStorageStats(db, user.school_id));
  }

  fail(400, 'Unknown ArixSchool 2.0 action.');
}

module.exports = async function v2Handler(req, res) {
  try { return await handle(req, res); }
  catch (error) { return sendError(res, error); }
};
module.exports._internals = {
  todayDashboard,
  globalSearch,
  studentProfile360,
  approvalDecide,
  enrollApplicant,
  rolloverExecute,
  gradebookLoad,
  gradebookSave,
  attendance2Save,
  importValidateAndCommit,
  importParseXlsx,
  unifiedCalendar,
  runSmartReminders,
  certificateNextNumber,
  inventoryAdjustStock,
  exportSchoolBackup,
  verifySchoolBackup,
  restoreSchoolBackup
};
