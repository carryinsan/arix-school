'use strict';
const { unpackModuleData, dedupeNotificationBatch, maybePruneNotificationsBackground, isInternalStorageRow } = require('./storage-optimizer');

/**
 * Interconnected, role-scoped, privacy-aware notification dispatcher for ArixSchool.
 *
 * Design principles:
 * 1. Strict school_id isolation (zero cross-school data bleed).
 * 2. Strict student/parent privacy filtering: ONLY student/parent-appropriate events are
 *    disclosed to students/parents. Staff-only, draft, moderation, withdrawn, archived, and
 *    restricted records are NEVER sent to students or parents.
 * 3. Precision staff/teacher/principal targeting:
 *    - Actors are NEVER notified of their own actions (excludeUserId).
 *    - Each staff role ONLY receives important, actionable, or directly related notifications
 *      (approvals, leave decisions, direct messages, class/subject assignments, substitutions,
 *      incidents, and notices explicitly addressed to their role or class).
 * 4. Multi-child clarity: parent notifications always name the child and class.
 * 5. Failsafe: notification dispatch never throws or breaks primary database writes.
 * 6. Schema-compatible: uses only existing columns of `user_notifications`
 *    (school_id, user_id, student_id, title, body, attendance_date, status, is_read).
 */

const PRIVATE_OR_INTERNAL_MODULES = new Set([
  'academic_years',
  'terms',
  'admissions',
  'admission_campaigns',
  'messages',
  'expenses',
  'leave',
  'staff_hr',
  'transport_incidents',
  'syllabus',
  'question_bank',
  'inventory',
  'visitors',
  'website_content',
  'hostel',
  'canteen',
  'health_incidents',
  'alumni',
  'campuses',
  'library_events',
  'clubs',
  'events',
  'gradebook_drafts',
  'certificate_sequences',
  'notification_preferences',
  'attendance_archives',
  'period_attendance_archives',
  'audit_archives'
]);

const STUDENT_PARENT_MODULES = new Set([
  'homework',
  'timetable',
  'substitutions',
  'resources',
  'report_cards',
  'remedial',
  'announcements',
  'calendar',
  'holidays',
  'transport',
  'certificates',
  'documents',
  'student_portfolios'
]);

const ALL_STAFF_ROLES = [
  'principal',
  'teacher',
  'librarian',
  'accountant',
  'transport_manager',
  'hr_manager',
  'admissions_officer',
  'staff'
];

const NON_TEACHING_STAFF_ROLES = [
  'librarian',
  'accountant',
  'transport_manager',
  'hr_manager',
  'admissions_officer',
  'staff'
];

function safeText(value, maxLen = 240) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function isoDate(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

const IMPORTANT_NOTIFICATION_CATEGORIES = new Set([
  'attendance', 'present', 'absent', 'late', 'excused',
  'marks', 'exam', 'approval', 'leave', 'fees',
  'incident', 'transport_incident', 'security', 'alert',
  'substitution', 'report_card', 'health_incident'
]);

const DEFAULT_NOTIFICATION_PREFS = Object.freeze({
  important_alerts: true,
  routine_updates: true,
  digest_frequency: 'instant',
  reminder_frequency: 'all'
});

function isImportantCategory(category) {
  return IMPORTANT_NOTIFICATION_CATEGORIES.has(String(category || '').trim().toLowerCase());
}

/**
 * Load saved user notification preferences from `school_module_records` (`module_key = 'notification_preferences'`).
 * Returns Map<userId, prefData>. Fails open to defaults only if the preference lookup itself errors.
 */
async function loadUserPreferences(db, schoolId, userIds) {
  const prefMap = new Map();
  const uniqueIds = [...new Set((userIds || []).filter(Boolean))];
  if (!schoolId || !uniqueIds.length) return prefMap;
  try {
    const { data, error } = await db
      .from('school_module_records')
      .select('created_by,data,updated_at')
      .eq('school_id', schoolId)
      .eq('module_key', 'notification_preferences')
      .neq('status', 'archived')
      .in('created_by', uniqueIds)
      .order('updated_at', { ascending: false })
      .limit(Math.min(1000, uniqueIds.length * 2));
    if (error || !Array.isArray(data)) return prefMap;
    for (const row of data) {
      const unpacked = unpackModuleData(row.data || {});
      const uid = unpacked.user_id || row.created_by;
      if (uid && !prefMap.has(uid)) {
        prefMap.set(uid, { ...DEFAULT_NOTIFICATION_PREFS, ...unpacked });
      }
    }
  } catch (err) {
    console.error('[ArixSchool Notifications] Preference lookup failed:', err && err.message ? err.message : 'error');
  }
  return prefMap;
}

/**
 * Evaluates whether a notification should be delivered to a user based on their saved preferences.
 */
function shouldDeliverNotification(pref, { category = 'update', isReminder = false, isDigest = false } = {}) {
  const p = pref ? { ...DEFAULT_NOTIFICATION_PREFS, ...pref } : DEFAULT_NOTIFICATION_PREFS;
  const important = isImportantCategory(category);

  if (isReminder) {
    const remFreq = String(p.reminder_frequency || 'all').toLowerCase();
    if (remFreq === 'off') return false;
    if (remFreq === 'important_only' && !important) return false;
    if (remFreq === 'daily_digest' && !isDigest && !important) return false;
  }

  if (important && p.important_alerts === false) return false;
  if (!important && p.routine_updates === false) return false;

  const digestFreq = String(p.digest_frequency || 'instant').toLowerCase();
  if (digestFreq === 'off' && !important) return false;

  return true;
}

async function filterRowsByPreferences(db, rows, opts = {}) {
  if (!Array.isArray(rows) || !rows.length) {
    return { allowed: [], skippedCount: 0 };
  }
  if (opts.bypassPreferences === true) {
    return { allowed: rows, skippedCount: 0 };
  }
  const bySchool = new Map();
  for (const r of rows) {
    if (!r || !r.school_id || !r.user_id) continue;
    if (!bySchool.has(r.school_id)) bySchool.set(r.school_id, new Set());
    bySchool.get(r.school_id).add(r.user_id);
  }
  const prefsBySchoolUser = new Map();
  for (const [sid, uidSet] of bySchool.entries()) {
    const map = await loadUserPreferences(db, sid, [...uidSet]);
    for (const [uid, pref] of map.entries()) {
      prefsBySchoolUser.set(`${sid}:${uid}`, pref);
    }
  }

  const allowed = [];
  let skippedCount = 0;
  for (const r of rows) {
    const pref = prefsBySchoolUser.get(`${r.school_id}:${r.user_id}`) || null;
    if (shouldDeliverNotification(pref, { category: r.status, isReminder: Boolean(opts.isReminder), isDigest: Boolean(opts.isDigest) })) {
      allowed.push(r);
    } else {
      skippedCount += 1;
    }
  }
  return { allowed, skippedCount };
}

/**
 * Inserts notification rows with preference enforcement and returns a full delivery report
 * so callers never silently swallow notification failures.
 */
async function insertBatchDetailed(db, rows, opts = {}) {
  if (!Array.isArray(rows) || !rows.length) {
    return { ok: true, attempted: 0, delivered: 0, failed: 0, skippedByPreference: 0, errors: [] };
  }
  const dedupedRows = dedupeNotificationBatch(rows);
  const { allowed, skippedCount } = await filterRowsByPreferences(db, dedupedRows, opts);
  if (!allowed.length) {
    return { ok: true, attempted: 0, delivered: 0, failed: 0, skippedByPreference: skippedCount, errors: [] };
  }

  // Trigger throttled non-blocking rolling cleanup once per 12h per school
  const firstSchoolId = allowed[0]?.school_id;
  if (firstSchoolId) maybePruneNotificationsBackground(db, firstSchoolId);

  let delivered = 0;
  let failed = 0;
  const errors = [];
  const CHUNK = 150;
  for (let i = 0; i < allowed.length; i += CHUNK) {
    const slice = allowed.slice(i, i + CHUNK);
    try {
      const { error } = await db.from('user_notifications').insert(slice);
      if (error) {
        const msg = error.code || error.message || 'insert_failed';
        console.error('[ArixSchool Notifications] Insert chunk failed:', msg);
        failed += slice.length;
        errors.push(String(msg));
      } else {
        delivered += slice.length;
      }
    } catch (err) {
      const msg = err && err.message ? err.message : 'insert_exception';
      console.error('[ArixSchool Notifications] Insert chunk threw:', msg);
      failed += slice.length;
      errors.push(String(msg));
    }
  }
  return {
    ok: failed === 0,
    attempted: allowed.length,
    delivered,
    failed,
    skippedByPreference: skippedCount,
    errors
  };
}

async function insertBatch(db, rows, opts = {}) {
  const report = await insertBatchDetailed(db, rows, opts);
  return report.delivered;
}

/**
 * Notify specific verified active users within a single school.
 * Always verifies school_id and active=true; excludes excludeUserId so actors never self-notify.
 */
async function notifyUsers(db, {
  schoolId,
  userIds,
  excludeUserId = null,
  category = 'task',
  eventDate = null,
  title,
  body,
  studentId = null,
  allowedRoles = null
}) {
  try {
    if (!schoolId || !title || !body || !Array.isArray(userIds) || !userIds.length) return 0;
    const candidateIds = [...new Set(userIds.filter(id => id && id !== excludeUserId))];
    if (!candidateIds.length) return 0;

    let q = db
      .from('school_users')
      .select('id,role,active')
      .eq('school_id', schoolId)
      .eq('active', true)
      .in('id', candidateIds)
      .limit(500);
    if (Array.isArray(allowedRoles) && allowedRoles.length) {
      q = q.in('role', allowedRoles);
    }
    const { data: users, error } = await q;
    if (error || !users || !users.length) return 0;

    const dateStr = isoDate(eventDate);
    const safeCat = safeText(category, 32).toLowerCase() || 'task';
    const safeTitle = safeText(title, 160);
    const safeBody = safeText(body, 480);

    const rows = users.map(u => ({
      school_id: schoolId,
      user_id: u.id,
      student_id: studentId || null,
      title: safeTitle,
      body: safeBody,
      attendance_date: dateStr,
      status: safeCat,
      is_read: false
    }));
    return await insertBatch(db, rows);
  } catch (err) {
    console.error('[ArixSchool Notifications] notifyUsers failed:', err && err.message ? err.message : 'error');
    return 0;
  }
}

/**
 * Notify all active users of specific roles within a school (excluding actor).
 */
async function notifyRoles(db, {
  schoolId,
  roles,
  excludeUserId = null,
  category = 'task',
  eventDate = null,
  title,
  body,
  studentId = null
}) {
  try {
    if (!schoolId || !title || !body || !Array.isArray(roles) || !roles.length) return 0;
    const { data: users, error } = await db
      .from('school_users')
      .select('id,role')
      .eq('school_id', schoolId)
      .eq('active', true)
      .in('role', roles)
      .limit(1000);
    if (error || !users || !users.length) return 0;

    const targets = users.filter(u => u.id && u.id !== excludeUserId);
    if (!targets.length) return 0;

    const dateStr = isoDate(eventDate);
    const safeCat = safeText(category, 32).toLowerCase() || 'task';
    const safeTitle = safeText(title, 160);
    const safeBody = safeText(body, 480);

    const rows = targets.map(u => ({
      school_id: schoolId,
      user_id: u.id,
      student_id: studentId || null,
      title: safeTitle,
      body: safeBody,
      attendance_date: dateStr,
      status: safeCat,
      is_read: false
    }));
    return await insertBatch(db, rows);
  } catch (err) {
    console.error('[ArixSchool Notifications] notifyRoles failed:', err && err.message ? err.message : 'error');
    return 0;
  }
}

/**
 * Notify active teachers assigned to a specific class (class teachers + optionally subject teachers).
 */
async function notifyClassTeachers(db, {
  schoolId,
  classId,
  excludeUserId = null,
  category = 'class_task',
  eventDate = null,
  title,
  body,
  includeSubjectTeachers = true
}) {
  try {
    if (!schoolId || !classId || !title || !body) return 0;
    const queries = [
      db.from('teacher_class_assignments').select('teacher_id').eq('school_id', schoolId).eq('class_id', classId).limit(100)
    ];
    if (includeSubjectTeachers) {
      queries.push(
        db.from('school_subjects').select('teacher_id').eq('school_id', schoolId).eq('class_id', classId).not('teacher_id', 'is', null).limit(200)
      );
    }
    const results = await Promise.all(queries);
    const ids = [];
    for (const r of results) {
      for (const row of (r.data || [])) {
        if (row.teacher_id) ids.push(row.teacher_id);
      }
    }
    if (!ids.length) return 0;
    return await notifyUsers(db, {
      schoolId,
      userIds: ids,
      excludeUserId,
      allowedRoles: ['teacher'],
      category,
      eventDate,
      title,
      body
    });
  } catch (err) {
    console.error('[ArixSchool Notifications] notifyClassTeachers failed:', err && err.message ? err.message : 'error');
    return 0;
  }
}

/**
 * Resolve active staff/teacher/principal user IDs matching given display names (case-insensitive exact match).
 */
async function findStaffIdsByNames(db, schoolId, names, roles = ALL_STAFF_ROLES) {
  try {
    const clean = [...new Set((names || []).map(n => safeText(n, 120).toLowerCase()).filter(Boolean))];
    if (!clean.length) return [];
    const { data, error } = await db
      .from('school_users')
      .select('id,full_name')
      .eq('school_id', schoolId)
      .eq('active', true)
      .in('role', roles)
      .limit(500);
    if (error || !data) return [];
    const wanted = new Set(clean);
    return data
      .filter(u => wanted.has(safeText(u.full_name, 120).toLowerCase()))
      .map(u => u.id);
  } catch {
    return [];
  }
}

/**
 * Resolves student names, classes, and active linked parent IDs for a set of studentIds
 * within a single school.
 */
async function resolveStudentContext(db, schoolId, studentIds) {
  const uniqueIds = [...new Set((studentIds || []).filter(Boolean))];
  if (!uniqueIds.length) {
    return { activeStudentIds: [], studentById: new Map(), classLabelByStudent: new Map(), parentsByStudent: new Map() };
  }

  const [stuRes, profRes, linkRes] = await Promise.all([
    db.from('school_users').select('id,full_name,active').eq('school_id', schoolId).eq('role', 'student').in('id', uniqueIds).limit(500),
    db.from('student_profiles').select('user_id,class_id').eq('school_id', schoolId).in('user_id', uniqueIds).limit(500),
    db.from('parent_student_links').select('parent_id,student_id').eq('school_id', schoolId).in('student_id', uniqueIds).limit(1000)
  ]);

  const activeStudents = (stuRes.data || []).filter(s => s.active !== false);
  const activeSet = new Set(activeStudents.map(s => s.id));
  const studentById = new Map(activeStudents.map(s => [s.id, safeText(s.full_name, 100) || 'Student']));

  const profiles = (profRes.data || []).filter(p => activeSet.has(p.user_id));
  const classIds = [...new Set(profiles.map(p => p.class_id).filter(Boolean))];
  let classById = new Map();
  if (classIds.length) {
    const clsRes = await db.from('school_classes').select('id,name,section').eq('school_id', schoolId).in('id', classIds).limit(200);
    classById = new Map((clsRes.data || []).map(c => [c.id, `${c.name}${c.section ? ' ' + c.section : ''}`]));
  }
  const classLabelByStudent = new Map();
  for (const p of profiles) {
    classLabelByStudent.set(p.user_id, classById.get(p.class_id) || 'Class');
  }

  const rawLinks = (linkRes.data || []).filter(l => activeSet.has(l.student_id) && l.parent_id);
  const candidateParentIds = [...new Set(rawLinks.map(l => l.parent_id))];
  let activeParentSet = new Set();
  if (candidateParentIds.length) {
    const parRes = await db.from('school_users').select('id,active').eq('school_id', schoolId).eq('role', 'parent').in('id', candidateParentIds).limit(1000);
    activeParentSet = new Set((parRes.data || []).filter(p => p.active !== false).map(p => p.id));
  }

  const parentsByStudent = new Map();
  for (const link of rawLinks) {
    if (!activeParentSet.has(link.parent_id)) continue;
    const list = parentsByStudent.get(link.student_id) || [];
    if (!list.includes(link.parent_id)) list.push(link.parent_id);
    parentsByStudent.set(link.student_id, list);
  }

  return {
    activeStudentIds: [...activeSet],
    studentById,
    classLabelByStudent,
    parentsByStudent
  };
}

/**
 * Notify specific students and their linked parents.
 * Builder receives ({ studentId, studentName, classLabel }) and returns { title, body }.
 */
async function notifyStudentsAndParents(db, {
  schoolId,
  studentIds,
  category = 'update',
  eventDate = null,
  includeStudents = true,
  includeParents = true,
  buildForStudent,
  buildForParent
}) {
  try {
    if (!schoolId || !Array.isArray(studentIds) || !studentIds.length) return 0;
    const ctx = await resolveStudentContext(db, schoolId, studentIds);
    if (!ctx.activeStudentIds.length) return 0;

    const dateStr = isoDate(eventDate);
    const safeCat = safeText(category, 32).toLowerCase() || 'update';
    const rows = [];

    for (const stuId of ctx.activeStudentIds) {
      const studentName = ctx.studentById.get(stuId) || 'Student';
      const classLabel = ctx.classLabelByStudent.get(stuId) || 'Class';
      const info = { studentId: stuId, studentName, classLabel };

      if (includeStudents && typeof buildForStudent === 'function') {
        const msg = buildForStudent(info);
        if (msg && msg.title && msg.body) {
          rows.push({
            school_id: schoolId,
            user_id: stuId,
            student_id: stuId,
            title: safeText(msg.title, 160),
            body: safeText(msg.body, 480),
            attendance_date: dateStr,
            status: safeCat,
            is_read: false
          });
        }
      }

      if (includeParents && typeof buildForParent === 'function') {
        const parents = ctx.parentsByStudent.get(stuId) || [];
        const msg = buildForParent(info);
        if (msg && msg.title && msg.body) {
          for (const parentId of parents) {
            rows.push({
              school_id: schoolId,
              user_id: parentId,
              student_id: stuId,
              title: safeText(msg.title, 160),
              body: safeText(msg.body, 480),
              attendance_date: dateStr,
              status: safeCat,
              is_read: false
            });
          }
        }
      }
    }

    return await insertBatch(db, rows);
  } catch (err) {
    console.error('[ArixSchool Notifications] notifyStudentsAndParents failed:', err && err.message ? err.message : 'error');
    return 0;
  }
}

/**
 * Like notifyStudentsAndParents, but returns a structured delivery report
 * `{ ok, attempted, delivered, failed, skippedByPreference, errors }` so callers
 * can surface warnings and audit delivery failures instead of swallowing them.
 */
async function notifyStudentsAndParentsDetailed(db, {
  schoolId,
  studentIds,
  category = 'update',
  eventDate = null,
  includeStudents = true,
  includeParents = true,
  isReminder = false,
  buildForStudent,
  buildForParent
}) {
  try {
    if (!schoolId || !Array.isArray(studentIds) || !studentIds.length) {
      return { ok: true, attempted: 0, delivered: 0, failed: 0, skippedByPreference: 0, errors: [] };
    }
    const ctx = await resolveStudentContext(db, schoolId, studentIds);
    if (!ctx.activeStudentIds.length) {
      return { ok: true, attempted: 0, delivered: 0, failed: 0, skippedByPreference: 0, errors: [] };
    }

    const dateStr = isoDate(eventDate);
    const safeCat = safeText(category, 32).toLowerCase() || 'update';
    const rows = [];

    for (const stuId of ctx.activeStudentIds) {
      const studentName = ctx.studentById.get(stuId) || 'Student';
      const classLabel = ctx.classLabelByStudent.get(stuId) || 'Class';
      const info = { studentId: stuId, studentName, classLabel };

      if (includeStudents && typeof buildForStudent === 'function') {
        const msg = buildForStudent(info);
        if (msg && msg.title && msg.body) {
          rows.push({
            school_id: schoolId,
            user_id: stuId,
            student_id: stuId,
            title: safeText(msg.title, 160),
            body: safeText(msg.body, 480),
            attendance_date: dateStr,
            status: safeCat,
            is_read: false
          });
        }
      }

      if (includeParents && typeof buildForParent === 'function') {
        const parents = ctx.parentsByStudent.get(stuId) || [];
        const msg = buildForParent(info);
        if (msg && msg.title && msg.body) {
          for (const parentId of parents) {
            rows.push({
              school_id: schoolId,
              user_id: parentId,
              student_id: stuId,
              title: safeText(msg.title, 160),
              body: safeText(msg.body, 480),
              attendance_date: dateStr,
              status: safeCat,
              is_read: false
            });
          }
        }
      }
    }

    return await insertBatchDetailed(db, rows, { isReminder });
  } catch (err) {
    const msg = err && err.message ? err.message : 'notification_dispatch_error';
    console.error('[ArixSchool Notifications] notifyStudentsAndParentsDetailed failed:', msg);
    return { ok: false, attempted: studentIds?.length || 0, delivered: 0, failed: studentIds?.length || 1, skippedByPreference: 0, errors: [msg] };
  }
}

/**
 * Notify all active students (and/or their linked parents) in a given class.
 */
async function notifyClass(db, {
  schoolId,
  classId,
  category = 'update',
  eventDate = null,
  includeStudents = true,
  includeParents = true,
  buildForStudent,
  buildForParent
}) {
  try {
    if (!schoolId || !classId) return 0;
    const { data: profiles, error } = await db
      .from('student_profiles')
      .select('user_id')
      .eq('school_id', schoolId)
      .eq('class_id', classId)
      .limit(500);
    if (error || !profiles || !profiles.length) return 0;
    const studentIds = profiles.map(p => p.user_id).filter(Boolean);
    return await notifyStudentsAndParents(db, {
      schoolId,
      studentIds,
      category,
      eventDate,
      includeStudents,
      includeParents,
      buildForStudent,
      buildForParent
    });
  } catch (err) {
    console.error('[ArixSchool Notifications] notifyClass failed:', err && err.message ? err.message : 'error');
    return 0;
  }
}

/**
 * Notify students and/or parents school-wide based on a strict audience allowlist.
 * Never notifies for 'teachers' or 'staff' audiences.
 */
async function notifySchoolAudience(db, {
  schoolId,
  audience = 'whole_school',
  category = 'notice',
  eventDate = null,
  title,
  body
}) {
  try {
    if (!schoolId || !title || !body) return 0;
    const aud = String(audience || '').toLowerCase();
    const roles = [];
    if (aud === 'whole_school') roles.push('student', 'parent');
    else if (aud === 'students') roles.push('student', 'parent');
    else if (aud === 'parents') roles.push('parent');
    else return 0;

    const { data: users, error } = await db
      .from('school_users')
      .select('id,role')
      .eq('school_id', schoolId)
      .eq('active', true)
      .in('role', roles)
      .limit(1500);
    if (error || !users || !users.length) return 0;

    const dateStr = isoDate(eventDate);
    const safeCat = safeText(category, 32).toLowerCase() || 'notice';
    const safeTitle = safeText(title, 160);
    const safeBody = safeText(body, 480);

    const rows = users.map(u => ({
      school_id: schoolId,
      user_id: u.id,
      student_id: u.role === 'student' ? u.id : null,
      title: safeTitle,
      body: safeBody,
      attendance_date: dateStr,
      status: safeCat,
      is_read: false
    }));
    return await insertBatch(db, rows);
  } catch (err) {
    console.error('[ArixSchool Notifications] notifySchoolAudience failed:', err && err.message ? err.message : 'error');
    return 0;
  }
}

/**
 * Privacy-filtered gate for student & parent module notifications.
 */
function shouldNotifyModuleRecord(moduleKey, record, isUpdate = false) {
  if (!STUDENT_PARENT_MODULES.has(moduleKey) || PRIVATE_OR_INTERNAL_MODULES.has(moduleKey)) {
    return false;
  }
  const status = String(record?.status || 'active').toLowerCase();
  const data = record?.data || {};
  const dataStatus = String(data.status || '').toLowerCase();

  if (status === 'archived' || dataStatus === 'archived') return false;

  if (moduleKey === 'homework') {
    if (dataStatus === 'draft' || status === 'draft') return false;
    return true;
  }
  if (moduleKey === 'report_cards') {
    return dataStatus === 'published' || status === 'published';
  }
  if (moduleKey === 'certificates') {
    return dataStatus === 'issued' || status === 'issued';
  }
  if (moduleKey === 'announcements' || moduleKey === 'calendar') {
    const aud = String(data.audience || 'whole_school').toLowerCase();
    return ['whole_school', 'students', 'parents', 'class'].includes(aud);
  }
  if (moduleKey === 'holidays') {
    const applies = String(data.applies_to || 'whole_school').toLowerCase();
    return ['whole_school', 'students'].includes(applies);
  }
  if (moduleKey === 'transport') {
    return Boolean(record?.student_id || data.student_id);
  }
  if (moduleKey === 'documents') {
    return Boolean(record?.student_id || data.student_id);
  }
  if (moduleKey === 'resources') {
    const aud = String(data.audience || 'class').toLowerCase();
    return ['class', 'school', 'student', 'parent'].includes(aud);
  }
  if (moduleKey === 'student_portfolios') {
    return Boolean(record?.student_id || data.student_id);
  }
  if (moduleKey === 'remedial') {
    return Boolean(record?.student_id || data.student_id);
  }
  if (moduleKey === 'timetable' || moduleKey === 'substitutions') {
    return Boolean(record?.class_id || data.class_id);
  }
  return false;
}

/**
 * Precision-targeted, role-scoped notification dispatcher for Principal, Teachers, and all Staff.
 * Only notifies relevant recipients for important or directly assigned tasks; excludes the actor.
 */
async function notifyStaffForModuleRecord(db, schoolId, moduleKey, record, isUpdate = false, actor = null) {
  try {
    if (!schoolId || !moduleKey || !record) return 0;
    const status = String(record.status || 'active').toLowerCase();
    const data = record.data || {};
    const dataStatus = String(data.status || '').toLowerCase();
    if (status === 'archived' || dataStatus === 'archived') return 0;

    // Restricted health records are strictly principal-only and never dispatched to other staff.
    if (moduleKey === 'health_incidents') return 0;

    const actorId = actor?.id || record.updated_by || record.created_by || null;
    const actorName = safeText(actor?.full_name || actor?.fullName || 'School staff', 80);
    const title = safeText(record.title, 100) || 'School update';
    const classId = record.class_id || data.class_id || null;
    let total = 0;

    // 1. Direct Staff Messages -> ONLY the addressed recipient
    if (moduleKey === 'messages') {
      if (data.recipient_id) {
        const subj = safeText(data.subject || title, 100);
        const preview = safeText(data.body || '', 200);
        const prefix = data.confidential ? 'Confidential Message' : 'Staff Message';
        total += await notifyUsers(db, {
          schoolId,
          userIds: [data.recipient_id],
          excludeUserId: actorId,
          allowedRoles: ALL_STAFF_ROLES,
          category: 'message',
          title: `${prefix} from ${actorName}: ${subj}`,
          body: preview || `You received a new staff message (${subj}).`
        });
      }
      return total;
    }

    // 2. Leave Requests -> Principal & HR on submission; ONLY the requester on approval/rejection
    if (moduleKey === 'leave') {
      const lStatus = dataStatus || 'submitted';
      const range = data.start_date && data.end_date ? `${data.start_date} to ${data.end_date}` : (data.start_date || 'upcoming dates');
      const leaveType = safeText(data.leave_type || 'Leave', 60);
      if (lStatus === 'submitted') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ['principal', 'hr_manager'],
          excludeUserId: actorId,
          category: 'approval',
          eventDate: data.start_date || null,
          title: `Leave Approval Needed: ${actorName}`,
          body: `${leaveType} request (${range}) — ${title}. Review in Leave Requests.`
        });
      } else if (lStatus === 'approved' || lStatus === 'rejected') {
        const requesterId = data.requester_id || record.created_by;
        if (requesterId) {
          const note = data.reviewer_note ? ` Note: ${safeText(data.reviewer_note, 140)}` : '';
          total += await notifyUsers(db, {
            schoolId,
            userIds: [requesterId],
            excludeUserId: actorId,
            allowedRoles: ALL_STAFF_ROLES,
            category: 'approval',
            eventDate: data.start_date || null,
            title: `Leave Request ${lStatus === 'approved' ? 'Approved' : 'Rejected'}`,
            body: `Your ${leaveType} request (${range}) was ${lStatus} by ${actorName}.${note}`
          });
        }
      }
      return total;
    }

    // 3. Expenses -> Principal on pending approval; Accountant/creator on approval/rejection/paid
    if (moduleKey === 'expenses') {
      const appStatus = String(data.approval_status || 'pending').toLowerCase();
      const amt = Number.isFinite(Number(data.amount)) ? `₹${Number(data.amount).toFixed(2)}` : '';
      const payee = safeText(data.payee || title, 80);
      if (appStatus === 'pending') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ['principal'],
          excludeUserId: actorId,
          category: 'approval',
          eventDate: data.expense_date || null,
          title: `Expense Approval Pending: ${payee}`,
          body: `${actorName} submitted ${amt ? amt + ' ' : ''}(${safeText(data.category || 'Expense', 60)}) for approval.`
        });
      } else if (['approved', 'rejected', 'paid'].includes(appStatus)) {
        const recipients = record.created_by ? [record.created_by] : [];
        if (recipients.length) {
          total += await notifyUsers(db, {
            schoolId,
            userIds: recipients,
            excludeUserId: actorId,
            allowedRoles: ['accountant', 'principal'],
            category: 'finance',
            eventDate: data.expense_date || null,
            title: `Expense ${appStatus.toUpperCase()}: ${payee}`,
            body: `Expense ${title}${amt ? ` (${amt})` : ''} was marked ${appStatus} by ${actorName}.`
          });
        }
        total += await notifyRoles(db, {
          schoolId,
          roles: ['accountant'],
          excludeUserId: actorId,
          category: 'finance',
          eventDate: data.expense_date || null,
          title: `Expense ${appStatus.toUpperCase()}: ${payee}`,
          body: `${title}${amt ? ` (${amt})` : ''} is now ${appStatus}.`
        });
      }
      return total;
    }

    // 4. Inventory -> Principal on pending approval; creator on approval/rejection
    if (moduleKey === 'inventory') {
      const appStatus = String(data.approval_status || '').toLowerCase();
      const loc = safeText(data.location || '', 60);
      if (appStatus === 'pending') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ['principal'],
          excludeUserId: actorId,
          category: 'approval',
          title: `Inventory Approval Pending: ${title}`,
          body: `${actorName} requested approval for ${title} (Qty: ${data.quantity ?? 1}${loc ? `, ${loc}` : ''}).`
        });
      } else if ((appStatus === 'approved' || appStatus === 'rejected') && record.created_by) {
        total += await notifyUsers(db, {
          schoolId,
          userIds: [record.created_by],
          excludeUserId: actorId,
          allowedRoles: ['librarian', 'staff', 'principal'],
          category: 'approval',
          title: `Inventory Request ${appStatus === 'approved' ? 'Approved' : 'Rejected'}`,
          body: `${title}${loc ? ` (${loc})` : ''} was ${appStatus} by ${actorName}.`
        });
      }
      return total;
    }

    // 5. Transport Incidents -> Principal & Transport Manager ONLY
    if (moduleKey === 'transport_incidents') {
      const incStatus = dataStatus || 'open';
      const route = safeText(data.route_name || title, 80);
      const cat = safeText(data.category || 'Incident', 60);
      total += await notifyRoles(db, {
        schoolId,
        roles: ['principal', 'transport_manager'],
        excludeUserId: actorId,
        category: 'incident',
        eventDate: data.incident_date || null,
        title: `Transport Incident (${incStatus.toUpperCase()}): ${route}`,
        body: `${cat} reported on ${route} (${data.incident_date || 'today'}): ${safeText(data.details || title, 200)}`
      });
      return total;
    }

    // 6. Transport Routes -> Transport Manager when modified by Principal
    if (moduleKey === 'transport') {
      total += await notifyRoles(db, {
        schoolId,
        roles: ['transport_manager'],
        excludeUserId: actorId,
        category: 'transport',
        title: `Transport Route ${isUpdate ? 'Updated' : 'Added'}: ${safeText(data.route_name || title, 80)}`,
        body: `${actorName} ${isUpdate ? 'updated' : 'created'} transport record "${title}".`
      });
      return total;
    }

    // 7. Admissions -> Principal & Admissions Officer for key application milestones
    if (moduleKey === 'admissions') {
      if (['submitted', 'under_review', 'accepted', 'enrolled'].includes(dataStatus)) {
        const applicant = safeText(data.applicant_name || title, 80);
        const grade = safeText(data.grade_applying || '', 40);
        total += await notifyRoles(db, {
          schoolId,
          roles: ['principal', 'admissions_officer'],
          excludeUserId: actorId,
          category: 'admissions',
          eventDate: data.application_date || null,
          title: `Admission ${dataStatus.replace('_', ' ')}: ${applicant}`,
          body: `${applicant}${grade ? ` (${grade})` : ''} application status is now ${dataStatus.replace('_', ' ')} (${actorName}).`
        });
      }
      return total;
    }

    // 8. Report Card Moderation -> Principal when awaiting moderation; drafting teacher when published/withdrawn
    if (moduleKey === 'report_cards') {
      const term = safeText(data.term || 'Term', 50);
      if (dataStatus === 'moderation') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ['principal'],
          excludeUserId: actorId,
          category: 'approval',
          title: `Report Card Awaiting Moderation: ${term}`,
          body: `${actorName} submitted "${title}" (${term}) for principal moderation.`
        });
      } else if ((dataStatus === 'published' || dataStatus === 'withdrawn') && record.created_by) {
        total += await notifyUsers(db, {
          schoolId,
          userIds: [record.created_by],
          excludeUserId: actorId,
          allowedRoles: ['teacher', 'principal'],
          category: 'class_task',
          title: `Report Card ${dataStatus === 'published' ? 'Published' : 'Withdrawn'}: ${term}`,
          body: `"${title}" (${term}) was marked ${dataStatus} by ${actorName}.`
        });
      }
      return total;
    }

    // 9. Teacher Substitutions -> Named substitute/absent teachers, class teachers & Principal
    if (moduleKey === 'substitutions') {
      const subj = safeText(data.subject || 'Period', 60);
      const subName = safeText(data.substitute_teacher || '', 80);
      const absName = safeText(data.absent_teacher || '', 80);
      const period = safeText(data.period_label || '', 30);
      const subDate = data.substitution_date || 'today';
      const summary = `${subName || 'Substitute'} covering ${subj}${period ? ` (${period})` : ''} for ${absName || 'absent teacher'} on ${subDate}.`;

      const namedIds = await findStaffIdsByNames(db, schoolId, [subName, absName], ['teacher']);
      if (namedIds.length) {
        total += await notifyUsers(db, {
          schoolId,
          userIds: namedIds,
          excludeUserId: actorId,
          allowedRoles: ['teacher'],
          category: 'schedule',
          eventDate: data.substitution_date || null,
          title: `Substitution Duty: ${subj} (${subDate})`,
          body: summary
        });
      }
      if (classId) {
        total += await notifyClassTeachers(db, {
          schoolId,
          classId,
          excludeUserId: actorId,
          category: 'schedule',
          eventDate: data.substitution_date || null,
          title: `Class Substitution: ${subj}`,
          body: summary,
          includeSubjectTeachers: false
        });
      }
      total += await notifyRoles(db, {
        schoolId,
        roles: ['principal'],
        excludeUserId: actorId,
        category: 'schedule',
        eventDate: data.substitution_date || null,
        title: `Teacher Substitution Logged: ${subj}`,
        body: summary
      });
      return total;
    }

    // 10. Timetable -> Assigned teacher(s) ONLY (not whole school)
    if (moduleKey === 'timetable') {
      const subj = safeText(data.subject || 'Class', 60);
      const day = safeText(data.day_of_week || '', 20);
      const time = data.start_time ? ` (${data.start_time}${data.end_time ? '–' + data.end_time : ''})` : '';
      const namedIds = await findStaffIdsByNames(db, schoolId, [data.teacher], ['teacher']);
      if (namedIds.length) {
        total += await notifyUsers(db, {
          schoolId,
          userIds: namedIds,
          excludeUserId: actorId,
          allowedRoles: ['teacher'],
          category: 'schedule',
          title: `Timetable ${isUpdate ? 'Updated' : 'Assigned'}: ${subj}`,
          body: `${day}${time} · ${title} was ${isUpdate ? 'updated' : 'scheduled'} by ${actorName}.`
        });
      } else if (classId) {
        total += await notifyClassTeachers(db, {
          schoolId,
          classId,
          excludeUserId: actorId,
          category: 'schedule',
          title: `Class Timetable ${isUpdate ? 'Updated' : 'Scheduled'}: ${subj}`,
          body: `${day}${time} · ${title} (${actorName}).`,
          includeSubjectTeachers: false
        });
      }
      return total;
    }

    // 11. Staff Documents -> ONLY the linked staff member + HR manager
    if (moduleKey === 'documents' && data.staff_id) {
      const docType = safeText(data.document_type || 'Document', 80);
      const exp = data.expiry_date ? ` Expires: ${data.expiry_date}.` : '';
      total += await notifyUsers(db, {
        schoolId,
        userIds: [data.staff_id],
        excludeUserId: actorId,
        allowedRoles: ALL_STAFF_ROLES,
        category: 'document',
        eventDate: data.expiry_date || data.issue_date || null,
        title: `Staff Document ${isUpdate ? 'Updated' : 'Added'}: ${docType}`,
        body: `${title} was ${isUpdate ? 'updated' : 'added'} to your staff records.${exp}`
      });
      return total;
    }

    // 12. Staff HR Records -> ONLY the linked staff member + HR/Principal coordination
    if (moduleKey === 'staff_hr') {
      const desig = safeText(data.designation || 'Staff profile', 80);
      if (data.user_id) {
        total += await notifyUsers(db, {
          schoolId,
          userIds: [data.user_id],
          excludeUserId: actorId,
          allowedRoles: ALL_STAFF_ROLES,
          category: 'hr',
          eventDate: data.document_expiry || null,
          title: `HR Profile ${isUpdate ? 'Updated' : 'Recorded'}: ${desig}`,
          body: `Your HR record (${desig}${data.department ? ` · ${safeText(data.department, 60)}` : ''}) was ${isUpdate ? 'updated' : 'created'}.`
        });
      }
      total += await notifyRoles(db, {
        schoolId,
        roles: actor?.role === 'hr_manager' ? ['principal'] : ['hr_manager'],
        excludeUserId: actorId,
        category: 'hr',
        eventDate: data.document_expiry || null,
        title: `Staff HR ${isUpdate ? 'Updated' : 'Added'}: ${title}`,
        body: `${actorName} ${isUpdate ? 'updated' : 'recorded'} HR details for ${title} (${desig}).`
      });
      return total;
    }

    // 13. Library Programmes -> Librarian when created/updated by Principal
    if (moduleKey === 'library_events') {
      total += await notifyRoles(db, {
        schoolId,
        roles: ['librarian'],
        excludeUserId: actorId,
        category: 'task',
        eventDate: data.event_date || null,
        title: `Library Programme ${isUpdate ? 'Updated' : 'Scheduled'}: ${title}`,
        body: `${safeText(data.category || 'Programme', 60)} on ${data.event_date || 'upcoming date'} (${actorName}).`
      });
      return total;
    }

    // 14. Visitors -> Named host ONLY if matched, otherwise front-desk staff
    if (moduleKey === 'visitors') {
      const visitor = safeText(data.visitor_name || title, 80);
      const hostIds = await findStaffIdsByNames(db, schoolId, [data.host_name], ALL_STAFF_ROLES);
      if (hostIds.length) {
        total += await notifyUsers(db, {
          schoolId,
          userIds: hostIds,
          excludeUserId: actorId,
          allowedRoles: ALL_STAFF_ROLES,
          category: 'task',
          title: `Visitor for You: ${visitor}`,
          body: `${visitor} logged to meet you. Purpose: ${safeText(data.purpose || title, 180)}.`
        });
      } else {
        total += await notifyRoles(db, {
          schoolId,
          roles: ['staff'],
          excludeUserId: actorId,
          category: 'task',
          title: `Visitor Logged: ${visitor}`,
          body: `${visitor}${data.host_name ? ` (Host: ${safeText(data.host_name, 60)})` : ''} — ${safeText(data.purpose || title, 160)}.`
        });
      }
      return total;
    }

    // 15. Certificates -> Principal & Admissions Officer on issuance/revocation
    if (moduleKey === 'certificates' && (dataStatus === 'issued' || dataStatus === 'revoked')) {
      total += await notifyRoles(db, {
        schoolId,
        roles: ['principal', 'admissions_officer'],
        excludeUserId: actorId,
        category: 'document',
        eventDate: data.issue_date || null,
        title: `Certificate ${dataStatus === 'issued' ? 'Issued' : 'Revoked'}: ${safeText(data.certificate_type || title, 80)}`,
        body: `${title} (${safeText(data.certificate_number || '', 40)}) was marked ${dataStatus} by ${actorName}.`
      });
      return total;
    }

    // 16. Events -> Principal & Staff on published/cancelled events
    if (moduleKey === 'events' && (dataStatus === 'published' || dataStatus === 'cancelled')) {
      total += await notifyRoles(db, {
        schoolId,
        roles: ['principal', 'staff'],
        excludeUserId: actorId,
        category: 'calendar',
        eventDate: data.start_date || null,
        title: `School Event ${dataStatus === 'published' ? 'Published' : 'Cancelled'}: ${title}`,
        body: `${safeText(data.category || 'Event', 50)} on ${data.start_date || 'scheduled date'}${data.venue ? ` at ${safeText(data.venue, 60)}` : ''}.`
      });
      return total;
    }

    // 17. Announcements -> Strictly scoped by audience (never sends student/parent-only notices to staff)
    if (moduleKey === 'announcements') {
      const aud = String(data.audience || 'whole_school').toLowerCase();
      const preview = safeText(data.body || title, 200);
      if (aud === 'whole_school') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ALL_STAFF_ROLES,
          excludeUserId: actorId,
          category: 'notice',
          eventDate: data.start_date || null,
          title: `School Notice: ${title}`,
          body: preview
        });
      } else if (aud === 'teachers') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ['teacher', 'principal'],
          excludeUserId: actorId,
          category: 'notice',
          eventDate: data.start_date || null,
          title: `Teachers Notice: ${title}`,
          body: preview
        });
      } else if (aud === 'staff') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ['principal', ...NON_TEACHING_STAFF_ROLES],
          excludeUserId: actorId,
          category: 'notice',
          eventDate: data.start_date || null,
          title: `Staff Circular: ${title}`,
          body: preview
        });
      } else if (aud === 'class' && classId) {
        total += await notifyClassTeachers(db, {
          schoolId,
          classId,
          excludeUserId: actorId,
          category: 'notice',
          eventDate: data.start_date || null,
          title: `Class Notice: ${title}`,
          body: preview
        });
      }
      return total;
    }

    // 18. Calendar -> Strictly scoped by audience
    if (moduleKey === 'calendar') {
      const aud = String(data.audience || 'whole_school').toLowerCase();
      const evType = safeText(data.event_type || 'Event', 30);
      const when = data.event_date ? ` on ${data.event_date}` : '';
      const desc = `${title} (${evType})${when}.`;
      if (aud === 'whole_school') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ALL_STAFF_ROLES,
          excludeUserId: actorId,
          category: 'calendar',
          eventDate: data.event_date || null,
          title: `School Calendar: ${title}`,
          body: desc
        });
      } else if (aud === 'teachers') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ['teacher', 'principal'],
          excludeUserId: actorId,
          category: 'calendar',
          eventDate: data.event_date || null,
          title: `Teachers Calendar: ${title}`,
          body: desc
        });
      } else if (aud === 'staff') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ['principal', ...NON_TEACHING_STAFF_ROLES],
          excludeUserId: actorId,
          category: 'calendar',
          eventDate: data.event_date || null,
          title: `Staff Calendar: ${title}`,
          body: desc
        });
      } else if (aud === 'class' && classId) {
        total += await notifyClassTeachers(db, {
          schoolId,
          classId,
          excludeUserId: actorId,
          category: 'calendar',
          eventDate: data.event_date || null,
          title: `Class Calendar: ${title}`,
          body: desc
        });
      }
      return total;
    }

    // 19. Holidays -> Strictly scoped by applies_to
    if (moduleKey === 'holidays') {
      const applies = String(data.applies_to || 'whole_school').toLowerCase();
      const range = data.start_date && data.end_date && data.end_date !== data.start_date
        ? `${data.start_date} to ${data.end_date}`
        : (data.start_date || '');
      const bodyText = range ? `Holiday scheduled for ${range}.` : `${title} has been added to the holiday calendar.`;
      if (applies === 'whole_school') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ALL_STAFF_ROLES,
          excludeUserId: actorId,
          category: 'holiday',
          eventDate: data.start_date || null,
          title: `School Holiday: ${title}`,
          body: bodyText
        });
      } else if (applies === 'teachers') {
        total += await notifyRoles(db, {
          schoolId,
          roles: ['teacher'],
          excludeUserId: actorId,
          category: 'holiday',
          eventDate: data.start_date || null,
          title: `Teachers Holiday: ${title}`,
          body: bodyText
        });
      } else if (applies === 'staff') {
        total += await notifyRoles(db, {
          schoolId,
          roles: NON_TEACHING_STAFF_ROLES,
          excludeUserId: actorId,
          category: 'holiday',
          eventDate: data.start_date || null,
          title: `Staff Holiday: ${title}`,
          body: bodyText
        });
      }
      return total;
    }

    return total;
  } catch (err) {
    console.error('[ArixSchool Notifications] notifyStaffForModuleRecord failed:', err && err.message ? err.message : 'error');
    return 0;
  }
}

async function notifyForModuleRecord(db, schoolId, moduleKey, record, isUpdate = false, actor = null) {
  if (!schoolId || !moduleKey || !record || isInternalStorageRow(record)) return 0;
  if (record.data && (record.data._z || record.data._k)) {
    record = { ...record, data: unpackModuleData(record.data) };
  }
  let total = 0;

  // A. Precision-targeted staff, teacher & principal notifications (only relevant tasks/messages)
  total += await notifyStaffForModuleRecord(db, schoolId, moduleKey, record, isUpdate, actor);

  // B. Privacy-filtered student & parent notifications
  try {
    if (!shouldNotifyModuleRecord(moduleKey, record, isUpdate)) return total;
    const data = record.data || {};
    const title = safeText(record.title, 100) || 'School update';
    const verb = isUpdate ? 'updated' : 'posted';
    const studentId = record.student_id || data.student_id || null;
    const classId = record.class_id || data.class_id || null;

    if (moduleKey === 'homework' && classId) {
      const subj = safeText(data.subject || 'Subject', 60);
      const due = data.due_date ? ` Due: ${data.due_date}.` : '';
      total += await notifyClass(db, {
        schoolId,
        classId,
        category: 'homework',
        eventDate: data.due_date || null,
        buildForStudent: ({ classLabel }) => ({
          title: `Homework ${isUpdate ? 'Updated' : 'Assigned'}: ${subj}`,
          body: `${title} (${classLabel}).${due}`
        }),
        buildForParent: ({ studentName, classLabel }) => ({
          title: `Homework for ${studentName}: ${subj}`,
          body: `${studentName} (${classLabel}) has homework ${verb}: ${title}.${due}`
        })
      });
      return total;
    }

    if (moduleKey === 'timetable' && classId) {
      const subj = safeText(data.subject || 'Class', 60);
      const day = safeText(data.day_of_week || '', 20);
      const time = data.start_time ? ` (${data.start_time}${data.end_time ? '–' + data.end_time : ''})` : '';
      total += await notifyClass(db, {
        schoolId,
        classId,
        category: 'timetable',
        buildForStudent: ({ classLabel }) => ({
          title: `Timetable ${isUpdate ? 'Updated' : 'Scheduled'}: ${subj}`,
          body: `${day}${time} · ${title} (${classLabel}).`
        }),
        buildForParent: ({ studentName, classLabel }) => ({
          title: `Timetable Update: ${studentName}`,
          body: `${studentName} (${classLabel}) timetable ${verb}: ${subj} on ${day}${time}.`
        })
      });
      return total;
    }

    if (moduleKey === 'substitutions' && classId) {
      const subj = safeText(data.subject || 'Period', 60);
      const subTeacher = safeText(data.substitute_teacher || 'Substitute teacher', 80);
      const period = safeText(data.period_label || '', 30);
      total += await notifyClass(db, {
        schoolId,
        classId,
        category: 'timetable',
        eventDate: data.substitution_date || null,
        buildForStudent: ({ classLabel }) => ({
          title: `Class Schedule Change: ${subj}`,
          body: `${subTeacher} will take ${subj}${period ? ` (${period})` : ''} on ${data.substitution_date || 'today'} for ${classLabel}.`
        }),
        buildForParent: ({ studentName, classLabel }) => ({
          title: `Schedule Update for ${studentName}`,
          body: `${subTeacher} will cover ${subj}${period ? ` (${period})` : ''} for ${studentName} (${classLabel}) on ${data.substitution_date || 'today'}.`
        })
      });
      return total;
    }

    if (moduleKey === 'resources') {
      const subj = safeText(data.subject || 'Study Material', 60);
      if (classId) {
        total += await notifyClass(db, {
          schoolId,
          classId,
          category: 'resource',
          buildForStudent: ({ classLabel }) => ({
            title: `New Study Resource: ${subj}`,
            body: `${title} has been shared for ${classLabel}.`
          }),
          buildForParent: ({ studentName, classLabel }) => ({
            title: `Study Resource for ${studentName}`,
            body: `New ${subj} resource shared for ${studentName} (${classLabel}): ${title}.`
          })
        });
        return total;
      }
      const aud = String(data.audience || 'school').toLowerCase();
      total += await notifySchoolAudience(db, {
        schoolId,
        audience: aud === 'parent' ? 'parents' : aud === 'student' ? 'students' : 'whole_school',
        category: 'resource',
        title: `Study Resource: ${subj}`,
        body: `${title} is now available in Learning Resources.`
      });
      return total;
    }

    if (moduleKey === 'report_cards' && studentId) {
      const term = safeText(data.term || 'Term', 50);
      const grade = data.grade ? ` Grade: ${safeText(data.grade, 20)}.` : '';
      total += await notifyStudentsAndParents(db, {
        schoolId,
        studentIds: [studentId],
        category: 'report_card',
        buildForStudent: () => ({
          title: `Report Card Published: ${term}`,
          body: `Your ${term} report card (${title}) is now published.${grade}`
        }),
        buildForParent: ({ studentName, classLabel }) => ({
          title: `Report Card Published: ${studentName}`,
          body: `${studentName} (${classLabel}) ${term} report card is now published.${grade}`
        })
      });
      return total;
    }

    if (moduleKey === 'remedial' && studentId) {
      const subj = safeText(data.subject || 'Learning Support', 60);
      total += await notifyStudentsAndParents(db, {
        schoolId,
        studentIds: [studentId],
        category: 'remedial',
        eventDate: data.start_date || null,
        buildForStudent: () => ({
          title: `Learning Support Plan: ${subj}`,
          body: `A ${subj} support plan (${title}) has been ${verb} for you.`
        }),
        buildForParent: ({ studentName, classLabel }) => ({
          title: `Learning Support Plan: ${studentName}`,
          body: `A ${subj} support plan (${title}) was ${verb} for ${studentName} (${classLabel}).`
        })
      });
      return total;
    }

    if (moduleKey === 'transport' && studentId) {
      const route = safeText(data.route_name || title, 80);
      const stop = data.stop_name ? ` Stop: ${safeText(data.stop_name, 60)}.` : '';
      const pickup = data.pickup_time ? ` Pickup: ${data.pickup_time}.` : '';
      total += await notifyStudentsAndParents(db, {
        schoolId,
        studentIds: [studentId],
        category: 'transport',
        buildForStudent: () => ({
          title: `Transport Update: ${route}`,
          body: `Your school transport details were ${verb}.${stop}${pickup}`
        }),
        buildForParent: ({ studentName }) => ({
          title: `Transport Update: ${studentName}`,
          body: `Transport route for ${studentName}: ${route}.${stop}${pickup}`
        })
      });
      return total;
    }

    if (moduleKey === 'certificates' && studentId) {
      const certType = safeText(data.certificate_type || 'Certificate', 80);
      total += await notifyStudentsAndParents(db, {
        schoolId,
        studentIds: [studentId],
        category: 'certificate',
        eventDate: data.issue_date || null,
        buildForStudent: () => ({
          title: `Certificate Issued: ${certType}`,
          body: `Your ${certType} (${title}) has been issued by the school.`
        }),
        buildForParent: ({ studentName }) => ({
          title: `Certificate Issued: ${studentName}`,
          body: `${certType} (${title}) has been issued for ${studentName}.`
        })
      });
      return total;
    }

    if (moduleKey === 'documents' && studentId) {
      const docType = safeText(data.document_type || 'Document', 80);
      total += await notifyStudentsAndParents(db, {
        schoolId,
        studentIds: [studentId],
        category: 'document',
        eventDate: data.issue_date || null,
        buildForStudent: () => ({
          title: `Document Added: ${docType}`,
          body: `${title} has been added to your student documents.`
        }),
        buildForParent: ({ studentName }) => ({
          title: `Document Added: ${studentName}`,
          body: `${docType} (${title}) has been added for ${studentName}.`
        })
      });
      return total;
    }

    if (moduleKey === 'student_portfolios' && studentId) {
      const cat = safeText(data.category || 'Portfolio', 60);
      total += await notifyStudentsAndParents(db, {
        schoolId,
        studentIds: [studentId],
        category: 'portfolio',
        buildForStudent: () => ({
          title: `Portfolio ${isUpdate ? 'Updated' : 'Recorded'}: ${cat}`,
          body: `${title} was ${verb} in your student portfolio.`
        }),
        buildForParent: ({ studentName }) => ({
          title: `Portfolio Update: ${studentName}`,
          body: `${studentName}'s ${cat} portfolio entry (${title}) was ${verb}.`
        })
      });
      return total;
    }

    if (moduleKey === 'announcements') {
      const aud = String(data.audience || 'whole_school').toLowerCase();
      const preview = safeText(data.body || title, 180);
      if (aud === 'class' && classId) {
        total += await notifyClass(db, {
          schoolId,
          classId,
          category: 'notice',
          eventDate: data.start_date || null,
          buildForStudent: () => ({ title: `Notice: ${title}`, body: preview }),
          buildForParent: ({ studentName }) => ({ title: `Class Notice (${studentName}): ${title}`, body: preview })
        });
        return total;
      }
      total += await notifySchoolAudience(db, {
        schoolId,
        audience: aud,
        category: 'notice',
        eventDate: data.start_date || null,
        title: `School Notice: ${title}`,
        body: preview
      });
      return total;
    }

    if (moduleKey === 'calendar') {
      const aud = String(data.audience || 'whole_school').toLowerCase();
      const evType = safeText(data.event_type || 'Event', 30);
      const when = data.event_date ? ` on ${data.event_date}` : '';
      const desc = `${title} (${evType})${when}.`;
      if (aud === 'class' && classId) {
        total += await notifyClass(db, {
          schoolId,
          classId,
          category: 'calendar',
          eventDate: data.event_date || null,
          buildForStudent: () => ({ title: `Calendar: ${title}`, body: desc }),
          buildForParent: ({ studentName }) => ({ title: `Calendar (${studentName}): ${title}`, body: desc })
        });
        return total;
      }
      total += await notifySchoolAudience(db, {
        schoolId,
        audience: aud,
        category: 'calendar',
        eventDate: data.event_date || null,
        title: `School Calendar: ${title}`,
        body: desc
      });
      return total;
    }

    if (moduleKey === 'holidays') {
      const applies = String(data.applies_to || 'whole_school').toLowerCase();
      const range = data.start_date && data.end_date && data.end_date !== data.start_date
        ? `${data.start_date} to ${data.end_date}`
        : (data.start_date || '');
      total += await notifySchoolAudience(db, {
        schoolId,
        audience: applies === 'students' ? 'students' : 'whole_school',
        category: 'holiday',
        eventDate: data.start_date || null,
        title: `School Holiday: ${title}`,
        body: range ? `Holiday scheduled for ${range}.` : `${title} has been added to the holiday calendar.`
      });
      return total;
    }

    return total;
  } catch (err) {
    console.error('[ArixSchool Notifications] notifyForModuleRecord failed:', err && err.message ? err.message : 'error');
    return total;
  }
}

module.exports = {
  PRIVATE_OR_INTERNAL_MODULES,
  STUDENT_PARENT_MODULES,
  ALL_STAFF_ROLES,
  NON_TEACHING_STAFF_ROLES,
  shouldNotifyModuleRecord,
  notifyUsers,
  notifyRoles,
  notifyClassTeachers,
  IMPORTANT_NOTIFICATION_CATEGORIES,
  DEFAULT_NOTIFICATION_PREFS,
  isImportantCategory,
  loadUserPreferences,
  shouldDeliverNotification,
  filterRowsByPreferences,
  insertBatchDetailed,
  resolveStudentContext,
  notifyStudentsAndParents,
  notifyStudentsAndParentsDetailed,
  notifyClass,
  notifySchoolAudience,
  notifyStaffForModuleRecord,
  notifyForModuleRecord,
  safeText
};
