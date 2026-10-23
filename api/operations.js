'use strict';

const crypto = require('node:crypto');
const {
  fail, getClient, assertSecrets, assertPost, assertOrigin,
  getSessionUser, requireUser, textField, validUuid, hashPassword, clientIp, rateLimit,
  randomPassword, randomId, audit, json, sendError
} = require('../lib/security');

const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const MAX_REQUEST_BYTES = 3 * 1024 * 1024;
const DOCUMENT_BUCKET = 'arixschool-documents';
const DOCUMENT_MIME = new Set([
  'application/pdf', 'image/jpeg', 'image/png', 'text/plain', 'text/csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
]);
const DOCUMENT_ROLE_CATEGORIES = {
  principal: ['admissions','student_record','staff','health','leave_supporting','library','general'],
  teacher: ['student_record','leave_supporting','general'],
  student: ['student_record','leave_supporting'], parent: ['student_record','leave_supporting'],
  academic_admin: ['admissions','student_record','leave_supporting','general'],
  finance_officer: ['student_record','general'], librarian: ['library','general'],
  transport_manager: ['student_record','leave_supporting','general'],
  admissions_officer: ['admissions','student_record','general'],
  hr_manager: ['staff','general'], inventory_manager: ['general'],
  health_officer: ['health','general'], receptionist: ['admissions','student_record','general'],
  activities_manager: ['student_record','general'], hostel_manager: ['student_record','general'],
  canteen_manager: ['general']
};

async function parseOperationsBody(req) {
  let body;
  let rawBytes = 0;
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    body = req.body;
    rawBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
  } else {
    const chunks = [];
    for await (const chunk of req) {
      rawBytes += chunk.length;
      if (rawBytes > MAX_REQUEST_BYTES) fail(413, 'Request body is too large. A document may be up to 2 MB.');
      chunks.push(Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw.trim()) fail(400, 'Request body is required.');
    try { body = JSON.parse(raw); } catch { fail(400, 'Request body must be valid JSON.'); }
  }
  if (rawBytes > MAX_REQUEST_BYTES) fail(413, 'Request body is too large. A document may be up to 2 MB.');
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Request body must be a JSON object.');
  if (body.action !== 'upload_document' && rawBytes > 256 * 1024) fail(413, 'This action exceeds the standard request size limit.');
  return body;
}

const STAFF_ROLES = [
  'academic_admin', 'finance_officer', 'librarian', 'transport_manager', 'admissions_officer',
  'hr_manager', 'inventory_manager', 'health_officer', 'receptionist', 'activities_manager',
  'hostel_manager', 'canteen_manager'
];
const ALL_ROLES = ['principal', 'teacher', 'student', 'parent', ...STAFF_ROLES];
const STAFF_PREFIX = {
  academic_admin: 'ARX-ACD-', finance_officer: 'ARX-FIN-', librarian: 'ARX-LIB-',
  transport_manager: 'ARX-TRN-', admissions_officer: 'ARX-ADM-', hr_manager: 'ARX-HR-',
  inventory_manager: 'ARX-INV-', health_officer: 'ARX-HLT-', receptionist: 'ARX-RCP-',
  activities_manager: 'ARX-ACT-', hostel_manager: 'ARX-HST-', canteen_manager: 'ARX-CAN-'
};

const MODULE_ROLES = {
  school_setup: ['principal'],
  academics: ['principal', 'academic_admin', 'teacher'],
  communications: ['principal', 'teacher', 'admissions_officer', 'receptionist'],
  finance: ['principal', 'finance_officer'],
  staff: ['principal', 'hr_manager'],
  transport: ['principal', 'transport_manager'],
  admissions: ['principal', 'admissions_officer'],
  library: ['principal', 'librarian'],
  inventory: ['principal', 'inventory_manager', 'librarian'],
  services: ['principal', 'receptionist', 'activities_manager', 'hostel_manager', 'canteen_manager', 'teacher'],
  health: ['principal', 'health_officer'],
  family_services: ['principal', 'teacher', 'parent', 'student', 'academic_admin', 'transport_manager', 'receptionist', 'activities_manager']
};

const RECORD_TYPES = {
  school_setup: ['academic_year', 'term', 'school_subject', 'class_section_note', 'school_setting', 'academic_calendar', 'campus'],
  academics: ['timetable_entry', 'substitute', 'lesson_plan', 'syllabus', 'homework', 'assignment', 'quiz', 'question_bank', 'exam_schedule', 'assessment_plan', 'learning_resource', 'student_portfolio', 'remedial_plan', 'report_card_note', 'teaching_calendar'],
  communications: ['notice', 'circular', 'parent_teacher_message', 'translated_notice', 'read_acknowledgement', 'announcement', 'meeting_record'],
  finance: ['fee_structure', 'concession', 'scholarship', 'refund', 'expense', 'reconciliation', 'accounting_export', 'finance_note'],
  staff: ['employee', 'leave_request', 'staff_attendance', 'employment_document', 'payroll_run', 'salary_slip', 'staff_announcement', 'substitute_request', 'staff_training'],
  transport: ['vehicle', 'route', 'stop', 'route_assignment', 'boarding_event', 'gps_event', 'transport_incident', 'route_change'],
  admissions: ['enquiry', 'application', 'admission_decision', 'admission_document', 'certificate', 'admission_campaign', 'website_content', 'alumni_profile'],
  library: ['library_fine', 'library_policy', 'library_requisition'],
  inventory: ['inventory_item', 'asset', 'requisition', 'purchase_order', 'equipment_maintenance', 'stock_movement'],
  services: ['visitor', 'appointment', 'event', 'club', 'competition', 'hostel_assignment', 'hostel_incident', 'canteen_transaction', 'alumni_event', 'activity_registration'],
  health: ['health_record', 'student_incident', 'health_alert', 'incident_followup'],
  family_services: ['leave_application', 'transport_change_request', 'parent_teacher_meeting', 'extracurricular_registration']
};
const FAMILY_TYPE_ROLES = {
  leave_application: ['principal', 'academic_admin', 'teacher'],
  transport_change_request: ['principal', 'transport_manager'],
  parent_teacher_meeting: ['principal', 'teacher', 'receptionist'],
  extracurricular_registration: ['principal', 'teacher', 'activities_manager']
};
const VALID_STATUSES = new Set([
  'draft', 'new', 'submitted', 'under_review', 'approved', 'rejected', 'accepted', 'waitlisted',
  'contacted', 'active', 'inactive', 'open', 'in_progress', 'completed', 'closed', 'cancelled',
  'pending', 'pending_verification', 'verified', 'published', 'returned', 'issued', 'overdue',
  'partial', 'paid', 'unpaid', 'requested', 'ordered', 'received', 'archived'
]);

function uuid(value, label) {
  if (!validUuid(value)) fail(400, `${label} is invalid.`);
  return value;
}
function numberValue(value, label, min, max) {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') fail(400, `${label} is required.`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) fail(400, `${label} must be between ${min} and ${max}.`);
  return Math.round((n + Number.EPSILON) * 100) / 100;
}
function intValue(value, label, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) fail(400, `${label} must be a whole number between ${min} and ${max}.`);
  return n;
}
function validDate(value, label, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(400, `${label} must be a valid date.`);
  const d = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== value) fail(400, `${label} must be a valid date.`);
  return value;
}
function cleanPayload(value) {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'Record details must be an object.');
  const keys = Object.keys(value);
  if (keys.length > 40) fail(400, 'A record can contain at most 40 detail fields.');
  const out = {};
  for (const key of keys) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(key)) fail(400, 'A record detail field has an invalid name.');
    const val = value[key];
    if (val === null || typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) out[key] = val;
    else if (typeof val === 'string') {
      if (val.length > 4000) fail(400, `Record detail "${key}" is too long.`);
      out[key] = val;
    } else if (Array.isArray(val) && val.length <= 100 && val.every(x => ['string', 'number', 'boolean'].includes(typeof x) && (typeof x !== 'string' || x.length <= 400))) {
      out[key] = val;
    } else fail(400, `Record detail "${key}" must be a text, number, boolean, or simple list value.`);
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > 32768) fail(413, 'Record details are too large.');
  return out;
}
function ensureModule(moduleKey) {
  if (typeof moduleKey !== 'string' || !Object.hasOwn(MODULE_ROLES, moduleKey)) fail(400, 'Choose a valid school module.');
  return moduleKey;
}
function ensureType(moduleKey, recordType) {
  if (typeof recordType !== 'string' || !(RECORD_TYPES[moduleKey] || []).includes(recordType)) {
    fail(400, 'Choose a valid record type for this module.');
  }
  return recordType;
}
function canAccessModule(user, moduleKey, write = false) {
  ensureModule(moduleKey);
  if ((MODULE_ROLES[moduleKey] || []).includes(user.role)) return;
  if (!write && user.role === 'student' && moduleKey === 'family_services') return;
  if (user.role === 'student' && moduleKey === 'family_services') return;
  fail(403, 'Your account does not have access to this school module.');
}
function assertFamilyTypeAccess(user, recordType, operation = 'read') {
  if (user.role === 'principal') return;
  if (user.role === 'parent' || user.role === 'student') {
    const familyTypes = ['leave_application', 'transport_change_request', 'parent_teacher_meeting', 'extracurricular_registration'];
    if (operation !== 'create' && operation !== 'read') fail(403, 'Family accounts cannot edit or archive submitted school requests.');
    if (!familyTypes.includes(recordType)) fail(403, 'This account cannot access that family request type.');
    return;
  }
  const allowed = FAMILY_TYPE_ROLES[recordType] || [];
  if (!allowed.includes(user.role)) fail(403, 'Your role cannot access this family request type.');
}
async function rows(query, label) {
  const { data, error } = await query;
  if (error) {
    if (['42P01', 'PGRST205'].includes(error.code) || /does not exist|schema cache/i.test(error.message || '')) {
      fail(503, 'The ArixSchool operations database migration has not been applied. Apply migrations/20261023_school_operations.sql in Supabase first.', 'MIGRATION_REQUIRED');
    }
    console.error(`[ArixSchool operations DB] ${label}:`, error.code || error.message);
    throw new Error(`${label} failed`);
  }
  return data || [];
}
async function one(query, label) {
  const result = await rows(query, label);
  return result[0] || null;
}
async function ensureStudent(db, schoolId, studentId) {
  uuid(studentId, 'Student');
  const student = await one(db.from('school_users').select('id,school_id,role,full_name,active')
    .eq('id', studentId).eq('school_id', schoolId).eq('role', 'student').maybeSingle(), 'student lookup');
  if (!student || !student.active) fail(404, 'An active student in this school could not be found.');
  return student;
}
async function ensureClass(db, schoolId, classId) {
  if (!classId) return null;
  uuid(classId, 'Class');
  const cls = await one(db.from('school_classes').select('id,name,section,school_id')
    .eq('id', classId).eq('school_id', schoolId).maybeSingle(), 'class lookup');
  if (!cls) fail(404, 'That class does not belong to this school.');
  return cls;
}
async function ensureTeacherClass(db, user, classId) {
  if (user.role !== 'teacher' || !classId) return;
  const [classRole, subjectRole] = await Promise.all([
    one(db.from('teacher_class_assignments').select('id').eq('school_id', user.school_id)
      .eq('teacher_id', user.id).eq('class_id', classId).maybeSingle(), 'teacher class permission'),
    one(db.from('school_subjects').select('id').eq('school_id', user.school_id)
      .eq('teacher_id', user.id).eq('class_id', classId).limit(1), 'teacher subject permission')
  ]);
  if (!classRole && !subjectRole) fail(403, 'You are not assigned to the selected class.');
}
async function ensureFamilyStudent(db, user, studentId) {
  await ensureStudent(db, user.school_id, studentId);
  if (user.role === 'student' && studentId === user.id) return;
  if (user.role === 'parent') {
    const link = await one(db.from('parent_student_links').select('id').eq('school_id', user.school_id)
      .eq('parent_id', user.id).eq('student_id', studentId).maybeSingle(), 'family link lookup');
    if (link) return;
  }
  if (user.role === 'principal' || STAFF_ROLES.includes(user.role) || user.role === 'teacher') return;
  fail(403, 'You may only create a record for yourself or a linked child.');
}
async function assignedClassIds(db, user) {
  if (user.role !== 'teacher') return [];
  const [classAssignments, subjects] = await Promise.all([
    rows(db.from('teacher_class_assignments').select('class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher class assignments'),
    rows(db.from('school_subjects').select('class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher subject assignments')
  ]);
  return [...new Set([...classAssignments.map(x => x.class_id), ...subjects.map(x => x.class_id)])];
}
async function assertRecordAccess(db, user, record) {
  if (user.role === 'parent' || user.role === 'student') {
    await ensureFamilyStudent(db, user, record.related_student_id);
    return;
  }
  if (user.role !== 'teacher') return;
  let profileClassId = null;
  if (record.related_student_id) {
    const profile = await one(db.from('student_profiles').select('class_id').eq('school_id', user.school_id)
      .eq('user_id', record.related_student_id).maybeSingle(), 'teacher record student scope');
    profileClassId = profile?.class_id || null;
  }
  if (record.related_class_id && profileClassId && record.related_class_id !== profileClassId) {
    fail(403, 'This record links a student and class outside your current assignment scope.');
  }
  const classId = record.related_class_id || profileClassId;
  if (classId) {
    await ensureTeacherClass(db, user, classId);
    return;
  }
  if (record.created_by !== user.id) fail(403, 'Teachers may only access unassigned records they created.');
}
async function validateRecordLinks(db, user, studentId, classId, familyRequest = false) {
  let resolvedClassId = classId || null;
  let profileClassId = null;
  if (studentId) {
    if (familyRequest && (user.role === 'parent' || user.role === 'student')) await ensureFamilyStudent(db, user, studentId);
    else await ensureStudent(db, user.school_id, studentId);
    const profile = await one(db.from('student_profiles').select('class_id').eq('school_id', user.school_id)
      .eq('user_id', studentId).maybeSingle(), 'record student profile');
    if (!profile) fail(409, 'The selected student has no student profile.');
    profileClassId = profile.class_id || null;
  }
  if (resolvedClassId) await ensureClass(db, user.school_id, resolvedClassId);
  if (familyRequest && (user.role === 'parent' || user.role === 'student')) {
    // Family requests always use the child's real current class, never a client-supplied class ID.
    resolvedClassId = profileClassId;
  }
  if (user.role === 'teacher') {
    if (profileClassId && resolvedClassId && profileClassId !== resolvedClassId) {
      fail(400, 'The selected student does not belong to the selected class.');
    }
    const permittedClassId = resolvedClassId || profileClassId;
    if (permittedClassId) await ensureTeacherClass(db, user, permittedClassId);
    else if (studentId) fail(403, 'A student-linked record must have a class assigned to your account.');
  }
  return resolvedClassId;
}
async function writeNotifications(db, schoolId, recipients, title, body, status = 'new') {
  const deduped = new Map();
  for (const recipient of recipients) {
    if (!recipient?.user_id) continue;
    const key = `${recipient.user_id}:${recipient.student_id || ''}`;
    deduped.set(key, {
      school_id: schoolId, user_id: recipient.user_id, student_id: recipient.student_id || null,
      title: String(title || 'ArixSchool update').slice(0, 180),
      body: String(body || '').slice(0, 4000), status: String(status || 'new').slice(0, 60), is_read: false
    });
  }
  const pending = [...deduped.values()];
  if (!pending.length) return { ok: true, count: 0 };
  let sent = 0;
  for (let i = 0; i < pending.length; i += 250) {
    const { error } = await db.from('user_notifications').insert(pending.slice(i, i + 250));
    if (error) {
      console.error('[ArixSchool notifications] insert failed:', error.code || error.message);
      return { ok: false, count: sent, message: 'The record was saved, but in-app notifications could not be stored.' };
    }
    sent += Math.min(250, pending.length - i);
  }
  return { ok: true, count: sent };
}
async function notifyStudentAndParents(db, schoolId, studentId, title, body, status = 'new') {
  const recipients = [{ user_id: studentId, student_id: studentId }];
  try {
    const links = await rows(db.from('parent_student_links').select('parent_id').eq('school_id', schoolId)
      .eq('student_id', studentId).limit(100), 'notification family links');
    for (const link of links) recipients.push({ user_id: link.parent_id, student_id: studentId });
  } catch (error) {
    console.error('[ArixSchool notifications] family lookup failed:', error?.message || error);
  }
  return writeNotifications(db, schoolId, recipients, title, body, status);
}
async function dispatchNoticeNotifications(db, user, record) {
  if (record.module_key !== 'communications' || !['notice', 'circular', 'announcement'].includes(record.record_type) || !['active', 'published'].includes(record.status)) return null;
  const rawAudience = String(record.payload?.audience || '').trim().toLowerCase();
  const audience = rawAudience || 'all school';
  const content = String(record.payload?.body || record.payload?.summary || record.title).trim().slice(0, 4000);
  const recipients = [];
  if (audience === 'class') {
    if (!record.related_class_id) return { ok: false, count: 0, message: 'A class-specific notice requires a real class assignment.' };
    const profiles = await rows(db.from('student_profiles').select('user_id').eq('school_id', user.school_id)
      .eq('class_id', record.related_class_id).limit(3000), 'notice class roster');
    const studentIds = profiles.map(profile => profile.user_id);
    for (const studentId of studentIds) recipients.push({ user_id: studentId, student_id: studentId });
    if (studentIds.length) {
      const links = await rows(db.from('parent_student_links').select('parent_id,student_id').eq('school_id', user.school_id)
        .in('student_id', studentIds).limit(10000), 'notice class guardians');
      for (const link of links) recipients.push({ user_id: link.parent_id, student_id: link.student_id });
    }
    const delivery = await writeNotifications(db, user.school_id, recipients, record.title, content, 'notice');
    return { ...delivery, audience: 'class students and linked guardians' };
  }
  let roles;
  if (audience === 'parents' || audience === 'parent') roles = ['parent'];
  else if (audience === 'students' || audience === 'student') roles = ['student'];
  else if (audience === 'staff') roles = ['principal', 'teacher', ...STAFF_ROLES];
  else if (audience === 'all school' || audience === 'all') roles = ALL_ROLES;
  else return { ok: false, count: 0, message: 'The notice audience is not recognized; no audience was notified.' };
  const users = await rows(db.from('school_users').select('id,role').eq('school_id', user.school_id)
    .eq('active', true).in('role', roles).limit(10000), 'notice audience users');
  for (const target of users) recipients.push({ user_id: target.id, student_id: target.role === 'student' ? target.id : null });
  return writeNotifications(db, user.school_id, recipients, record.title, content, 'notice');
}
async function dispatchFamilyRequestNotifications(db, user, record) {
  if (record.module_key !== 'family_services' || !['parent', 'student'].includes(user.role)) return null;
  const roles = ['principal', ...(FAMILY_TYPE_ROLES[record.record_type] || []).filter(role => role !== 'principal')];
  const users = await rows(db.from('school_users').select('id').eq('school_id', user.school_id).eq('active', true).in('role', roles).limit(5000), 'family request reviewers');
  const recipients = users.filter(target => target.id !== user.id).map(target => ({ user_id: target.id, student_id: record.related_student_id || null }));
  if (record.related_class_id && (FAMILY_TYPE_ROLES[record.record_type] || []).includes('teacher')) {
    const [classAssignments, subjectAssignments] = await Promise.all([
      rows(db.from('teacher_class_assignments').select('teacher_id').eq('school_id', user.school_id).eq('class_id', record.related_class_id).limit(500), 'family request class teachers'),
      rows(db.from('school_subjects').select('teacher_id').eq('school_id', user.school_id).eq('class_id', record.related_class_id).not('teacher_id', 'is', null).limit(500), 'family request subject teachers')
    ]);
    const teacherIds = [...new Set([...classAssignments.map(x => x.teacher_id), ...subjectAssignments.map(x => x.teacher_id)].filter(Boolean))];
    if (teacherIds.length) {
      const teachers = await rows(db.from('school_users').select('id').eq('school_id', user.school_id).eq('role', 'teacher').eq('active', true).in('id', teacherIds).limit(500), 'family request active teachers');
      for (const teacher of teachers) recipients.push({ user_id: teacher.id, student_id: record.related_student_id || null });
    }
  }
  return writeNotifications(db, user.school_id, recipients, 'New family request needs review', `${record.title} was submitted and needs review.`, 'submitted');
}
async function addFeatureEvent(db, user, recordId, eventType, oldRecord, newRecord) {
  const { error } = await db.from('school_feature_events').insert({
    school_id: user.school_id, record_id: recordId, actor_user_id: user.id, event_type: eventType,
    old_version: oldRecord ? oldRecord.version : null, new_version: newRecord ? newRecord.version : null,
    old_state: oldRecord ? { title: oldRecord.title, status: oldRecord.status, payload: oldRecord.payload, version: oldRecord.version } : null,
    new_state: newRecord ? { title: newRecord.title, status: newRecord.status, payload: newRecord.payload, version: newRecord.version } : null
  });
  if (error) console.error('[ArixSchool operations] feature history write failed:', error.code || error.message);
}
async function loadSchool(db, user) {
  return one(db.from('schools').select('id,school_code,name,created_at').eq('id', user.school_id).maybeSingle(), 'school lookup');
}
async function listReferenceData(db, user) {
  if (user.role === 'student') {
    const profile = await one(db.from('student_profiles').select('user_id,class_id,roll_no').eq('school_id', user.school_id).eq('user_id', user.id).maybeSingle(), 'student own profile');
    const own = [{ id: user.id, fullName: user.full_name, loginId: user.login_id, classId: profile?.class_id || null, rollNo: profile?.roll_no || '' }];
    const classes = profile?.class_id ? await rows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).eq('id', profile.class_id).limit(1), 'student class') : [];
    return { students: own, classes: classes.map(c => ({ id:c.id, name:c.name, section:c.section })) };
  }
  if (user.role === 'parent') {
    const links = await rows(db.from('parent_student_links').select('student_id').eq('school_id', user.school_id).eq('parent_id', user.id).limit(100), 'parent lookup links');
    const ids = [...new Set(links.map(x => x.student_id))];
    if (!ids.length) return { students: [], classes: [] };
    const [profiles, users] = await Promise.all([
      rows(db.from('student_profiles').select('user_id,class_id,roll_no').eq('school_id', user.school_id).in('user_id', ids).limit(100), 'linked student profiles'),
      rows(db.from('school_users').select('id,full_name,login_id,active').eq('school_id', user.school_id).eq('role', 'student').eq('active', true).in('id', ids).order('full_name').limit(100), 'linked student names')
    ]);
    const profileMap = new Map(profiles.map(p => [p.user_id, p]));
    const classIds = [...new Set(profiles.map(p => p.class_id).filter(Boolean))];
    const classes = classIds.length ? await rows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).in('id', classIds).limit(100), 'linked student classes') : [];
    return { students: users.map(s => ({ id:s.id, fullName:s.full_name, loginId:s.login_id, classId:profileMap.get(s.id)?.class_id || null, rollNo:profileMap.get(s.id)?.roll_no || '' })), classes: classes.map(c => ({ id:c.id, name:c.name, section:c.section })) };
  }
  requireUser(user, ['principal', ...STAFF_ROLES, 'academic_admin', 'teacher']);
  const [profiles, users] = await Promise.all([
    rows(db.from('student_profiles').select('user_id,class_id,roll_no,created_at').eq('school_id', user.school_id).limit(3000), 'student roster'),
    rows(db.from('school_users').select('id,full_name,login_id,active').eq('school_id', user.school_id).eq('role', 'student').eq('active', true).order('full_name').limit(3000), 'student names')
  ]);
  const profileMap = new Map(profiles.map(p => [p.user_id, p]));
  let classes;
  if (user.role === 'teacher') {
    const [classRoles, subjectRoles] = await Promise.all([
      rows(db.from('teacher_class_assignments').select('class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher lookup classes'),
      rows(db.from('school_subjects').select('class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher lookup subjects')
    ]);
    const allowed = [...new Set([...classRoles.map(x=>x.class_id), ...subjectRoles.map(x=>x.class_id)])];
    classes = allowed.length ? await rows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).in('id', allowed).order('name').order('section').limit(1000), 'assigned class list') : [];
    const allowedSet = new Set(allowed);
    return { students: users.filter(s => allowedSet.has(profileMap.get(s.id)?.class_id)).map(s => ({ id:s.id, fullName:s.full_name, loginId:s.login_id, classId:profileMap.get(s.id)?.class_id || null, rollNo:profileMap.get(s.id)?.roll_no || '' })), classes: classes.map(c => ({id:c.id,name:c.name,section:c.section})) };
  }
  classes = await rows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).order('name').order('section').limit(1000), 'class list');
  return {
    students: users.map(s => ({ id: s.id, fullName: s.full_name, loginId: s.login_id, classId: profileMap.get(s.id)?.class_id || null, rollNo: profileMap.get(s.id)?.roll_no || '' })),
    classes: classes.map(c => ({ id: c.id, name: c.name, section: c.section }))
  };
}
async function createStaff(db, user, body) {
  requireUser(user, ['principal']);
  const role = textField(body.role, 'Staff role', 2, 40);
  if (!STAFF_ROLES.includes(role)) fail(400, 'Choose a valid staff role.');
  const fullName = textField(body.fullName, 'Full name', 1, 120);
  const email = body.email === undefined || body.email === null || String(body.email).trim() === ''
    ? null : textField(body.email, 'Email', 5, 254).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email address.');
  const password = randomPassword(18);
  const hashed = await hashPassword(password);
  let loginId = randomId(STAFF_PREFIX[role] || 'ARX-STF-', 7);
  let result;
  for (let attempt = 0; attempt < 3; attempt++) {
    result = await db.from('school_users').insert({
      school_id: user.school_id, role, login_id: loginId, email, full_name: fullName,
      password_salt: hashed.password_salt, password_hash: hashed.password_hash, active: true
    }).select('id,role,login_id,email,full_name,active,created_at').single();
    if (!result.error) break;
    if (result.error.code === '23505' && attempt < 2) { loginId = randomId(STAFF_PREFIX[role] || 'ARX-STF-', 7); continue; }
    if (result.error.code === '23514') fail(409, 'The deployed database has not enabled this staff role. Apply the school-operations migration.');
    if (result.error.code === '42P01' || result.error.code === 'PGRST205') fail(503, 'The ArixSchool operations migration has not been applied.', 'MIGRATION_REQUIRED');
    console.error('[ArixSchool operations DB] staff creation:', result.error.code || result.error.message);
    throw new Error('staff creation failed');
  }
  await audit(db, user, 'staff_account_created', 'school_user', result.data.id, { role });
  return { user: result.data, credentials: { loginId, password }, message: 'Staff account created. The password is shown once; securely share it with the staff member.' };
}
async function handleRecordAction(db, user, body) {
  const action = body.action;
  const moduleKey = ensureModule(body.module);

  if (action === 'list_records') {
    canAccessModule(user, moduleKey, false);
    let query = db.from('school_feature_records').select('id,module_key,record_type,title,status,related_student_id,related_class_id,amount,due_date,reference_code,payload,version,created_by,updated_by,created_at,updated_at')
      .eq('school_id', user.school_id).eq('module_key', moduleKey).is('archived_at', null)
      .order('created_at', { ascending: false }).limit(300);
    if (body.recordType) query = query.eq('record_type', ensureType(moduleKey, String(body.recordType)));
    if (body.status && VALID_STATUSES.has(String(body.status))) query = query.eq('status', body.status);
    if (user.role === 'student') query = query.eq('related_student_id', user.id);
    if (user.role === 'parent') {
      const links = await rows(db.from('parent_student_links').select('student_id').eq('school_id', user.school_id).eq('parent_id', user.id).limit(100), 'family links');
      const ids = links.map(x => x.student_id);
      if (!ids.length) return { records: [] };
      query = query.in('related_student_id', ids);
    }
    if (moduleKey === 'family_services' && user.role !== 'principal' && user.role !== 'parent' && user.role !== 'student') {
      const allowedTypes = Object.entries(FAMILY_TYPE_ROLES).filter(([, roles]) => roles.includes(user.role)).map(([type]) => type);
      if (!allowedTypes.length) return { records: [] };
      query = query.in('record_type', allowedTypes);
    }
    if (user.role === 'teacher') {
      const classIds = await assignedClassIds(db, user);
      if (classIds.length) query = query.or(`related_class_id.in.(${classIds.join(',')}),created_by.eq.${user.id}`);
      else query = query.eq('created_by', user.id);
    }
    const records = await rows(query, 'feature records');
    return { records };
  }

  if (action === 'create_record') {
    canAccessModule(user, moduleKey, true);
    const recordType = ensureType(moduleKey, textField(body.recordType, 'Record type', 2, 60));
    if (moduleKey === 'family_services') assertFamilyTypeAccess(user, recordType, 'create');
    if ((user.role === 'parent' || user.role === 'student') && !(moduleKey === 'family_services' && ['leave_application', 'transport_change_request', 'parent_teacher_meeting', 'extracurricular_registration'].includes(recordType))) {
      fail(403, 'This account can only submit permitted family-service requests.');
    }
    const title = textField(body.title, 'Title', 1, 180);
    let status = body.status === undefined ? 'active' : textField(body.status, 'Status', 2, 40);
    if (user.role === 'parent' || user.role === 'student') status = 'submitted';
    if (!VALID_STATUSES.has(status)) fail(400, 'Choose a valid status.');
    const studentId = body.studentId ? uuid(body.studentId, 'Student') : null;
    let classId = body.classId ? uuid(body.classId, 'Class') : null;
    const amount = body.amount === undefined || body.amount === null || body.amount === '' ? null : numberValue(body.amount, 'Amount', 0, 10000000000);
    const dueDate = validDate(body.dueDate, 'Due date', true);
    const referenceCode = body.referenceCode ? textField(body.referenceCode, 'Reference code', 1, 100) : null;
    const payload = cleanPayload(body.payload);
    const isFamilyRequester = user.role === 'parent' || user.role === 'student';
    if (isFamilyRequester && !studentId) fail(400, 'Choose the student this request is for.');
    if (moduleKey === 'communications' && recordType === 'notice' && !String(payload.audience || '').trim()) fail(400, 'Choose a notice audience before publishing.');
    if (user.role === 'teacher' && moduleKey === 'communications' && ['notice','circular','announcement'].includes(recordType) && String(payload.audience || '').trim().toLowerCase() !== 'class') fail(403, 'Teachers may publish notices only to a class they are assigned to.');
    if (moduleKey === 'communications' && recordType === 'notice' && String(payload.audience || '').toLowerCase() === 'class' && !classId) fail(400, 'Choose a class for a class-specific notice.');
    classId = await validateRecordLinks(db, user, studentId, classId, isFamilyRequester);
    const insert = await db.from('school_feature_records').insert({
      school_id: user.school_id, module_key: moduleKey, record_type: recordType, title, status,
      related_student_id: studentId, related_class_id: classId, amount, due_date: dueDate,
      reference_code: referenceCode, payload, created_by: user.id, updated_by: user.id
    }).select('id,module_key,record_type,title,status,related_student_id,related_class_id,amount,due_date,reference_code,payload,version,created_by,updated_by,created_at,updated_at').single();
    if (insert.error) {
      if (insert.error.code === '23505') fail(409, 'That reference code is already in use for this school module.');
      if (insert.error.code === '23514') fail(400, 'One of the supplied fields is not valid.');
      console.error('[ArixSchool operations DB] record creation:', insert.error.code || insert.error.message);
      throw new Error('feature record creation failed');
    }
    await addFeatureEvent(db, user, insert.data.id, 'created', null, insert.data);
    await audit(db, user, 'feature_record_created', moduleKey, insert.data.id, { recordType });
    let notifications = null;
    if (moduleKey === 'communications') notifications = await dispatchNoticeNotifications(db, user, insert.data).catch(error => {
      console.error('[ArixSchool notifications] dispatch failed:', error?.message || error);
      return { ok: false, count: 0, message: 'The record was saved, but notification dispatch failed.' };
    });
    if (moduleKey === 'family_services' && isFamilyRequester) notifications = await dispatchFamilyRequestNotifications(db, user, insert.data).catch(error => {
      console.error('[ArixSchool notifications] family request dispatch failed:', error?.message || error);
      return { ok: false, count: 0, message: 'The request was saved, but the review notification failed.' };
    });
    return { record: insert.data, notifications };
  }

  if (action === 'update_record') {
    canAccessModule(user, moduleKey, true);
    if (user.role === 'parent' || user.role === 'student') fail(403, 'Submitted family requests cannot be edited here; ask the school office to update the record.');
    const recordId = uuid(body.recordId, 'Record');
    const version = intValue(body.version, 'Record version', 1, 2147483647);
    const oldRecord = await one(db.from('school_feature_records').select('*').eq('id', recordId).eq('school_id', user.school_id).eq('module_key', moduleKey).is('archived_at', null).maybeSingle(), 'feature record lookup');
    if (!oldRecord) fail(404, 'Record not found.');
    ensureType(moduleKey, oldRecord.record_type);
    if (moduleKey === 'family_services') assertFamilyTypeAccess(user, oldRecord.record_type, 'update');
    await assertRecordAccess(db, user, oldRecord);
    const patch = { updated_by: user.id, updated_at: new Date().toISOString(), version: version + 1 };
    if (version !== oldRecord.version) fail(409, 'This record changed in another session. Reload it and try again.');
    if (body.title !== undefined) patch.title = textField(body.title, 'Title', 1, 180);
    if (body.status !== undefined) {
      const nextStatus = textField(body.status, 'Status', 2, 40);
      if (!VALID_STATUSES.has(nextStatus)) fail(400, 'Choose a valid status.');
      patch.status = nextStatus;
    }
    if (body.studentId !== undefined) patch.related_student_id = body.studentId ? uuid(body.studentId, 'Student') : null;
    if (body.classId !== undefined) patch.related_class_id = body.classId ? uuid(body.classId, 'Class') : null;
    const nextStudentId = Object.prototype.hasOwnProperty.call(patch, 'related_student_id') ? patch.related_student_id : oldRecord.related_student_id;
    const nextClassId = Object.prototype.hasOwnProperty.call(patch, 'related_class_id') ? patch.related_class_id : oldRecord.related_class_id;
    if (nextStudentId || nextClassId) {
      const checkedClass = await validateRecordLinks(db, user, nextStudentId, nextClassId, false);
      if (user.role === 'teacher' && checkedClass !== nextClassId) patch.related_class_id = checkedClass;
    }
    if (body.amount !== undefined) patch.amount = body.amount === null || body.amount === '' ? null : numberValue(body.amount, 'Amount', 0, 10000000000);
    if (body.dueDate !== undefined) patch.due_date = validDate(body.dueDate, 'Due date', true);
    if (body.referenceCode !== undefined) patch.reference_code = body.referenceCode ? textField(body.referenceCode, 'Reference code', 1, 100) : null;
    if (body.payload !== undefined) patch.payload = cleanPayload(body.payload);
    if (user.role === 'teacher' && moduleKey === 'communications' && ['notice','circular','announcement'].includes(oldRecord.record_type)) {
      const audience = String(patch.payload?.audience ?? oldRecord.payload?.audience ?? '').trim().toLowerCase();
      if (audience !== 'class' || !(patch.related_class_id || oldRecord.related_class_id)) fail(403, 'Teachers may publish notices only to a class they are assigned to.');
    }
    const updated = await db.from('school_feature_records').update(patch).eq('id', recordId).eq('school_id', user.school_id).eq('module_key', moduleKey).eq('version', version).is('archived_at', null)
      .select('id,module_key,record_type,title,status,related_student_id,related_class_id,amount,due_date,reference_code,payload,version,created_by,updated_by,created_at,updated_at').maybeSingle();
    if (updated.error) {
      if (updated.error.code === '23505') fail(409, 'That reference code is already in use for this school module.');
      if (updated.error.code === '23514') fail(400, 'One of the supplied fields is not valid.');
      console.error('[ArixSchool DB] feature record update:', updated.error.code || updated.error.message);
      throw new Error('feature record update failed');
    }
    const saved = updated.data;
    if (!saved) fail(409, 'This record changed or was archived. Reload the list and try again.');
    await addFeatureEvent(db, user, recordId, 'updated', oldRecord, saved);
    await audit(db, user, 'feature_record_updated', moduleKey, recordId, { recordType: oldRecord.record_type });
    let notifications = null;
    if (moduleKey === 'communications' && !['active', 'published'].includes(oldRecord.status)) {
      notifications = await dispatchNoticeNotifications(db, user, saved).catch(error => {
        console.error('[ArixSchool notifications] dispatch failed:', error?.message || error);
        return { ok: false, count: 0, message: 'The record was saved, but notification dispatch failed.' };
      });
    }
    if (moduleKey === 'family_services' && oldRecord.status !== saved.status) {
      const recipients = [{ user_id: oldRecord.created_by, student_id: oldRecord.related_student_id || null }];
      if (oldRecord.related_student_id && oldRecord.related_student_id !== oldRecord.created_by) recipients.push({ user_id: oldRecord.related_student_id, student_id: oldRecord.related_student_id });
      notifications = await writeNotifications(db, user.school_id, recipients, 'School request updated', `${oldRecord.title}: status is now ${saved.status.replace(/_/g, ' ')}.`, saved.status).catch(error => {
        console.error('[ArixSchool notifications] family status dispatch failed:', error?.message || error);
        return { ok: false, count: 0, message: 'The record was updated, but notification dispatch failed.' };
      });
    }
    return { record: saved, notifications };
  }

  if (action === 'archive_record') {
    canAccessModule(user, moduleKey, true);
    if (user.role === 'parent' || user.role === 'student') fail(403, 'You cannot archive school records.');
    const recordId = uuid(body.recordId, 'Record');
    const oldRecord = await one(db.from('school_feature_records').select('*').eq('id', recordId).eq('school_id', user.school_id).eq('module_key', moduleKey).is('archived_at', null).maybeSingle(), 'feature record lookup');
    if (!oldRecord) fail(404, 'Record not found.');
    if (moduleKey === 'family_services') assertFamilyTypeAccess(user, oldRecord.record_type, 'archive');
    await assertRecordAccess(db, user, oldRecord);
    const saved = await one(db.from('school_feature_records').update({ archived_at: new Date().toISOString(), status: 'archived', updated_at: new Date().toISOString(), updated_by: user.id, version: oldRecord.version + 1 })
      .eq('id', recordId).eq('school_id', user.school_id).eq('version', oldRecord.version).is('archived_at', null)
      .select('id,module_key,record_type,title,status,version').maybeSingle(), 'feature record archive');
    if (!saved) fail(409, 'This record changed. Reload the list and try again.');
    await addFeatureEvent(db, user, recordId, 'archived', oldRecord, saved);
    await audit(db, user, 'feature_record_archived', moduleKey, recordId, { recordType: oldRecord.record_type });
    return { record: saved };
  }

  if (action === 'record_history') {
    canAccessModule(user, moduleKey, false);
    const recordId = uuid(body.recordId, 'Record');
    const record = await one(db.from('school_feature_records').select('id,record_type,created_by,related_student_id,related_class_id').eq('id', recordId).eq('school_id', user.school_id).eq('module_key', moduleKey).maybeSingle(), 'history record lookup');
    if (!record) fail(404, 'Record not found.');
    if (moduleKey === 'family_services') assertFamilyTypeAccess(user, record.record_type, 'read');
    await assertRecordAccess(db, user, record);
    const events = await rows(db.from('school_feature_events').select('id,event_type,old_version,new_version,old_state,new_state,created_at,actor_user_id').eq('school_id', user.school_id).eq('record_id', recordId).order('created_at', { ascending: false }).limit(100), 'record history');
    return { events };
  }
  fail(400, 'Unknown operations action.');
}

async function listInvoices(db, user) {
  requireUser(user, ['principal', 'finance_officer', 'student', 'parent']);
  let query = db.from('school_fee_invoices').select('id,school_id,invoice_no,student_id,class_id,academic_year,fee_head,amount,discount_amount,due_date,status,notes,created_by,created_at,updated_at')
    .eq('school_id', user.school_id).order('created_at', { ascending: false }).limit(500);
  if (user.role === 'student') query = query.eq('student_id', user.id);
  if (user.role === 'parent') {
    const links = await rows(db.from('parent_student_links').select('student_id').eq('school_id', user.school_id).eq('parent_id', user.id).limit(100), 'family invoice links');
    const ids = links.map(x => x.student_id);
    if (!ids.length) return { invoices: [] };
    query = query.in('student_id', ids);
  }
  const invoices = await rows(query, 'fee invoices');
  if (!invoices.length) return { invoices: [] };
  const ids = invoices.map(x => x.id);
  const paymentColumns = ['parent', 'student'].includes(user.role)
    ? 'id,invoice_id,student_id,amount,method,external_reference,status,paid_at,verified_at,created_at'
    : 'id,school_id,invoice_id,student_id,amount,method,external_reference,idempotency_key,status,paid_at,created_by,verified_by,verified_at,created_at';
  const payments = await rows(db.from('school_fee_payments').select(paymentColumns)
    .eq('school_id', user.school_id).in('invoice_id', ids).order('created_at', { ascending: false }).limit(2000), 'fee payments');
  const names = await rows(db.from('school_users').select('id,full_name,login_id').eq('school_id', user.school_id).in('id', [...new Set(invoices.map(x => x.student_id))]), 'invoice student names');
  const nameById = new Map(names.map(n => [n.id, n]));
  const paymentsByInvoice = new Map();
  for (const p of payments) {
    if (!paymentsByInvoice.has(p.invoice_id)) paymentsByInvoice.set(p.invoice_id, []);
    paymentsByInvoice.get(p.invoice_id).push(p);
  }
  return { invoices: invoices.map(inv => {
    const rowsForInvoice = paymentsByInvoice.get(inv.id) || [];
    const paid = rowsForInvoice.filter(p => p.status === 'verified').reduce((sum, p) => sum + Number(p.amount), 0);
    return { ...inv, student: nameById.get(inv.student_id) || null, paid_amount: Math.round(paid * 100) / 100,
      outstanding_amount: Math.max(0, Math.round((Number(inv.amount) - Number(inv.discount_amount) - paid) * 100) / 100),
      payments: rowsForInvoice };
  }) };
}
async function createInvoice(db, user, body) {
  requireUser(user, ['principal', 'finance_officer']);
  const student = await ensureStudent(db, user.school_id, uuid(body.studentId, 'Student'));
  const profile = await one(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', student.id).maybeSingle(), 'invoice student profile');
  if (!profile) fail(409, 'The student profile has no active class. Update the student record before creating an invoice.');
  const classId = body.classId ? uuid(body.classId, 'Class') : profile.class_id;
  await ensureClass(db, user.school_id, classId);
  const academicYear = textField(body.academicYear, 'Academic year', 1, 40);
  const feeHead = textField(body.feeHead, 'Fee category', 1, 100);
  const amount = numberValue(body.amount, 'Invoice amount', 0.01, 10000000000);
  const discountAmount = body.discountAmount === undefined || body.discountAmount === '' ? 0 : numberValue(body.discountAmount, 'Discount', 0, amount);
  if (discountAmount >= amount) fail(400, 'Discount must be lower than the invoice amount. Use a scholarship/waiver record for a fully waived fee.');
  const dueDate = validDate(body.dueDate, 'Due date');
  const notes = body.notes ? textField(body.notes, 'Notes', 1, 2000, true) || '' : '';
  const invoiceNo = `ARX-FEE-${new Date().getUTCFullYear()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const result = await db.from('school_fee_invoices').insert({
    school_id: user.school_id, invoice_no: invoiceNo, student_id: student.id, class_id: classId,
    academic_year: academicYear, fee_head: feeHead, amount, discount_amount: discountAmount,
    due_date: dueDate, notes, created_by: user.id
  }).select('id,invoice_no,student_id,class_id,academic_year,fee_head,amount,discount_amount,due_date,status,notes,created_at').single();
  if (result.error) {
    if (result.error.code === '23505') fail(409, 'Invoice number collision; retry the request.');
    console.error('[ArixSchool operations DB] invoice creation:', result.error.code || result.error.message);
    throw new Error('invoice creation failed');
  }
  await audit(db, user, 'fee_invoice_created', 'fee_invoice', result.data.id, { invoiceNo, amount, discountAmount });
  const notifications = await notifyStudentAndParents(db, user.school_id, student.id, 'New school fee invoice', `${invoiceNo}: ${feeHead} invoice for INR ${(amount - discountAmount).toFixed(2)} is due on ${dueDate}.`, 'fee_invoice').catch(error => {
    console.error('[ArixSchool notifications] invoice dispatch failed:', error?.message || error);
    return { ok: false, count: 0, message: 'Invoice was created, but notification dispatch failed.' };
  });
  return { invoice: result.data, notifications };
}
async function createPayment(db, user, body) {
  requireUser(user, ['principal', 'finance_officer']);
  const invoiceId = uuid(body.invoiceId, 'Invoice');
  const invoice = await one(db.from('school_fee_invoices').select('id,student_id,status,amount,discount_amount').eq('id', invoiceId).eq('school_id', user.school_id).maybeSingle(), 'payment invoice lookup');
  if (!invoice || invoice.status === 'cancelled') fail(404, 'An open invoice could not be found.');
  const amount = numberValue(body.amount, 'Payment amount', 0.01, 10000000000);
  const method = textField(body.method, 'Payment method', 2, 32);
  if (!['cash', 'cheque', 'bank_transfer', 'demand_draft', 'other'].includes(method)) {
    if (method === 'online') fail(503, 'Online payment is not enabled because no payment gateway credentials or verified webhook are configured. No online charge was attempted.', 'PAYMENT_GATEWAY_NOT_CONFIGURED');
    fail(400, 'Choose a supported offline payment method.');
  }
  const externalReference = body.externalReference ? textField(body.externalReference, 'Transaction reference', 1, 120) : '';
  const idempotencyKey = body.idempotencyKey ? textField(body.idempotencyKey, 'Idempotency key', 16, 120) : crypto.randomUUID();
  const result = await db.from('school_fee_payments').insert({
    school_id: user.school_id, invoice_id: invoice.id, student_id: invoice.student_id, amount,
    method, external_reference: externalReference, idempotency_key: idempotencyKey,
    status: 'pending_verification', created_by: user.id
  }).select('id,invoice_id,student_id,amount,method,external_reference,status,created_at').single();
  if (result.error) {
    if (result.error.code === '23505') {
      const old = await one(db.from('school_fee_payments').select('id,invoice_id,student_id,amount,method,external_reference,status,created_at').eq('school_id', user.school_id).eq('idempotency_key', idempotencyKey).maybeSingle(), 'idempotent payment lookup');
      if (old) {
        if (old.invoice_id !== invoice.id || Number(old.amount) !== amount || old.method !== method || String(old.external_reference || '') !== externalReference) {
          fail(409, 'This idempotency key belongs to a different payment request. Reload the invoice before submitting a new payment.');
        }
        return { payment: old, duplicateRequest: true, message: 'This payment request was already saved; the existing record is returned.' };
      }
      fail(409, 'This payment request key was already used. Reload the invoice before retrying.');
    }
    console.error('[ArixSchool operations DB] payment creation:', result.error.code || result.error.message);
    throw new Error('payment record creation failed');
  }
  await audit(db, user, 'fee_payment_submitted', 'fee_payment', result.data.id, { invoiceId, amount, method });
  return { payment: result.data, message: 'Payment record saved as pending verification. The invoice remains unpaid until an authorized finance user verifies it.' };
}
async function handleFeeAction(db, user, body) {
  if (body.action === 'list_invoices') return listInvoices(db, user);
  if (body.action === 'create_invoice') return createInvoice(db, user, body);
  if (body.action === 'create_payment') return createPayment(db, user, body);
  if (body.action === 'list_payments') {
    requireUser(user, ['principal', 'finance_officer']);
    const payments = await rows(db.from('school_fee_payments').select('id,invoice_id,student_id,amount,method,external_reference,status,paid_at,created_by,verified_by,verified_at,created_at')
      .eq('school_id', user.school_id).order('created_at', { ascending: false }).limit(500), 'payment list');
    if (!payments.length) return { payments: [] };
    const [names, invoices] = await Promise.all([
      rows(db.from('school_users').select('id,full_name,login_id').eq('school_id', user.school_id).in('id', [...new Set(payments.map(x => x.student_id))]), 'payment student names'),
      rows(db.from('school_fee_invoices').select('id,invoice_no,fee_head').eq('school_id', user.school_id).in('id', [...new Set(payments.map(x => x.invoice_id))]), 'payment invoice references')
    ]);
    const nameMap = new Map(names.map(n => [n.id, n]));
    const invMap = new Map(invoices.map(i => [i.id, i]));
    return { payments: payments.map(p => ({ ...p, student: nameMap.get(p.student_id) || null, invoice: invMap.get(p.invoice_id) || null })) };
  }
  if (body.action === 'verify_payment') {
    requireUser(user, ['principal', 'finance_officer']);
    const paymentId = uuid(body.paymentId, 'Payment');
    const result = await db.rpc('arixschool_verify_fee_payment', { p_school_id: user.school_id, p_payment_id: paymentId, p_verified_by: user.id });
    if (result.error) {
      if (result.error.code === '42883' || /function .* does not exist/i.test(result.error.message || '')) fail(503, 'Fee verification database function is missing. Apply the school-operations migration.', 'MIGRATION_REQUIRED');
      console.error('[ArixSchool operations DB] verify payment:', result.error.code || result.error.message);
      throw new Error('payment verification failed');
    }
    if (!result.data?.ok) {
      const errors = { payment_not_found: [404, 'Payment record not found.'], payment_not_pending: [409, 'This payment is no longer pending verification.'], invoice_unavailable: [409, 'This invoice is cancelled or unavailable.'], overpayment: [409, 'Verifying this payment would overpay the invoice. Reconcile the pending payments first.'] };
      const e = errors[result.data?.error] || [400, 'Payment could not be verified.'];
      fail(e[0], e[1]);
    }
    await audit(db, user, 'fee_payment_verified', 'fee_payment', paymentId, { invoiceStatus: result.data.invoice_status });
    return { result: result.data, message: 'Payment verified and invoice balance recalculated by the database.' };
  }
  if (body.action === 'reject_payment') {
    requireUser(user, ['principal', 'finance_officer']);
    const paymentId = uuid(body.paymentId, 'Payment');
    const { data, error } = await db.from('school_fee_payments').update({ status: 'rejected' }).eq('id', paymentId).eq('school_id', user.school_id).eq('status', 'pending_verification')
      .select('id,invoice_id,amount,status').maybeSingle();
    if (error) throw new Error('payment rejection failed');
    if (!data) fail(409, 'The payment does not exist or is no longer pending.');
    await audit(db, user, 'fee_payment_rejected', 'fee_payment', paymentId, {});
    return { payment: data };
  }
  if (body.action === 'cancel_invoice') {
    requireUser(user, ['principal', 'finance_officer']);
    const invoiceId = uuid(body.invoiceId, 'Invoice');
    const invoice = await one(db.from('school_fee_invoices').select('id,status').eq('id', invoiceId).eq('school_id', user.school_id).maybeSingle(), 'invoice cancellation lookup');
    if (!invoice) fail(404, 'Invoice not found.');
    if (invoice.status === 'paid' || invoice.status === 'partial') fail(409, 'An invoice with a verified payment cannot be cancelled. Record an authorized refund/adjustment instead.');
    const saved = await one(db.from('school_fee_invoices').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', invoiceId).eq('school_id', user.school_id).eq('status', 'open').select('id,invoice_no,status').maybeSingle(), 'invoice cancellation');
    if (!saved) fail(409, 'Invoice status changed; reload before trying again.');
    await audit(db, user, 'fee_invoice_cancelled', 'fee_invoice', invoiceId, {});
    return { invoice: saved };
  }
  fail(400, 'Unknown fee action.');
}
async function handleLibraryAction(db, user, body) {
  if (body.action === 'list_books') {
    requireUser(user, ['principal', 'librarian']);
    const books = await rows(db.from('school_library_books').select('id,isbn,title,author,category,total_copies,available_copies,shelf_location,status,created_at,updated_at')
      .eq('school_id', user.school_id).order('title').limit(1000), 'library books');
    return { books };
  }
  if (body.action === 'create_book') {
    requireUser(user, ['principal', 'librarian']);
    const title = textField(body.title, 'Book title', 1, 180);
    const author = body.author ? textField(body.author, 'Author', 1, 180) : '';
    const isbn = body.isbn ? textField(body.isbn, 'ISBN', 1, 32) : '';
    const category = body.category ? textField(body.category, 'Category', 1, 100) : '';
    const totalCopies = intValue(body.totalCopies, 'Total copies', 0, 100000);
    const shelfLocation = body.shelfLocation ? textField(body.shelfLocation, 'Shelf location', 1, 100) : '';
    const result = await db.from('school_library_books').insert({
      school_id: user.school_id, isbn, title, author, category, total_copies: totalCopies,
      available_copies: totalCopies, shelf_location: shelfLocation, created_by: user.id
    }).select('id,isbn,title,author,category,total_copies,available_copies,shelf_location,status,created_at').single();
    if (result.error) {
      if (result.error.code === '23505') fail(409, 'A book with this ISBN is already in the catalogue.');
      console.error('[ArixSchool operations DB] book creation:', result.error.code || result.error.message);
      throw new Error('book creation failed');
    }
    await audit(db, user, 'library_book_created', 'library_book', result.data.id, { title });
    return { book: result.data };
  }
  if (body.action === 'list_loans') {
    requireUser(user, ['principal', 'librarian']);
    const loans = await rows(db.from('school_library_loans').select('id,book_id,student_id,issue_date,due_date,return_date,status,issued_by,returned_by,created_at')
      .eq('school_id', user.school_id).order('created_at', { ascending: false }).limit(1000), 'library loans');
    if (!loans.length) return { loans: [] };
    const [books, students] = await Promise.all([
      rows(db.from('school_library_books').select('id,title,isbn').eq('school_id', user.school_id).in('id', [...new Set(loans.map(x => x.book_id))]), 'loan books'),
      rows(db.from('school_users').select('id,full_name,login_id').eq('school_id', user.school_id).in('id', [...new Set(loans.map(x => x.student_id))]), 'loan students')
    ]);
    const bookMap = new Map(books.map(x => [x.id, x]));
    const studentMap = new Map(students.map(x => [x.id, x]));
    return { loans: loans.map(l => ({ ...l, book: bookMap.get(l.book_id) || null, student: studentMap.get(l.student_id) || null, overdue: l.status === 'issued' && l.due_date < new Date().toISOString().slice(0, 10) })) };
  }
  if (body.action === 'issue_book') {
    requireUser(user, ['principal', 'librarian']);
    const bookId = uuid(body.bookId, 'Book');
    const studentId = uuid(body.studentId, 'Student');
    const dueDate = validDate(body.dueDate, 'Due date');
    const result = await db.rpc('arixschool_issue_library_book', { p_school_id: user.school_id, p_book_id: bookId, p_student_id: studentId, p_due_date: dueDate, p_issued_by: user.id });
    if (result.error) {
      if (result.error.code === '42883' || /function .* does not exist/i.test(result.error.message || '')) fail(503, 'Library issue database function is missing. Apply the school-operations migration.', 'MIGRATION_REQUIRED');
      console.error('[ArixSchool operations DB] issue book:', result.error.code || result.error.message);
      throw new Error('library issue failed');
    }
    if (!result.data?.ok) {
      const errors = { book_not_found: [404, 'Book not found or inactive.'], out_of_stock: [409, 'No available copies remain.'], student_not_found: [404, 'Active student not found.'], invalid_due_date: [400, 'Due date must not be earlier than today.'] };
      const e = errors[result.data?.error] || [400, 'Book could not be issued.']; fail(e[0], e[1]);
    }
    await audit(db, user, 'library_book_issued', 'library_loan', result.data.loan_id, { bookId, studentId });
    return { loanId: result.data.loan_id, message: 'Book issued and available-copy count updated atomically.' };
  }
  if (body.action === 'return_book') {
    requireUser(user, ['principal', 'librarian']);
    const loanId = uuid(body.loanId, 'Loan');
    const result = await db.rpc('arixschool_return_library_book', { p_school_id: user.school_id, p_loan_id: loanId, p_returned_by: user.id });
    if (result.error) {
      if (result.error.code === '42883' || /function .* does not exist/i.test(result.error.message || '')) fail(503, 'Library return database function is missing. Apply the school-operations migration.', 'MIGRATION_REQUIRED');
      console.error('[ArixSchool operations DB] return book:', result.error.code || result.error.message);
      throw new Error('library return failed');
    }
    if (!result.data?.ok) {
      const errors = { loan_not_found: [404, 'Loan not found.'], loan_not_active: [409, 'This loan has already been returned or closed.'] };
      const e = errors[result.data?.error] || [400, 'Book could not be returned.']; fail(e[0], e[1]);
    }
    await audit(db, user, 'library_book_returned', 'library_loan', loanId, {});
    return { result: result.data, message: 'Book returned and available-copy count updated atomically.' };
  }
  if (body.action === 'update_book_status') {
    requireUser(user, ['principal', 'librarian']);
    const bookId = uuid(body.bookId, 'Book');
    const status = textField(body.status, 'Book status', 2, 20);
    if (!['active', 'inactive', 'archived'].includes(status)) fail(400, 'Choose a valid book status.');
    const saved = await one(db.from('school_library_books').update({ status, updated_at: new Date().toISOString() }).eq('id', bookId).eq('school_id', user.school_id).select('id,title,status').maybeSingle(), 'book status update');
    if (!saved) fail(404, 'Book not found.');
    await audit(db, user, 'library_book_status_updated', 'library_book', bookId, { status });
    return { book: saved };
  }
  fail(400, 'Unknown library action.');
}

function documentCategoryAllowed(user, category) {
  const allowed = DOCUMENT_ROLE_CATEGORIES[user.role] || [];
  if (!allowed.includes(category)) fail(403, 'Your role cannot access documents in this category.');
}
function safeFilename(value) {
  const original = String(value || '').normalize('NFKC').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const cleaned = original.replace(/[^A-Za-z0-9._() -]/g, '_').replace(/\s+/g, ' ').slice(0, 180);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'document';
}
async function assertDocumentStudentScope(db, user, studentId) {
  if (!studentId) return null;
  await ensureStudent(db, user.school_id, studentId);
  if (user.role === 'student' || user.role === 'parent') {
    await ensureFamilyStudent(db, user, studentId);
    return studentId;
  }
  if (user.role === 'teacher') {
    const profile = await one(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', studentId).maybeSingle(), 'document student class lookup');
    if (!profile) fail(404, 'Student profile not found.');
    await ensureTeacherClass(db, user, profile.class_id);
  }
  return studentId;
}
async function accessibleDocumentRows(db, user) {
  let query = db.from('school_documents').select('id,original_name,content_type,size_bytes,category,related_student_id,uploaded_by,created_at,archived_at')
    .eq('school_id', user.school_id).is('archived_at', null).order('created_at', { ascending: false }).limit(500);
  const categories = DOCUMENT_ROLE_CATEGORIES[user.role] || [];
  if (!categories.length) fail(403, 'Your role cannot access document storage.');
  query = query.in('category', categories);
  if (user.role === 'student') query = query.eq('related_student_id', user.id);
  else if (user.role === 'parent') {
    const links = await rows(db.from('parent_student_links').select('student_id').eq('school_id', user.school_id).eq('parent_id', user.id).limit(100), 'document family links');
    const ids = links.map(x => x.student_id);
    if (!ids.length) return [];
    query = query.in('related_student_id', ids);
  } else if (user.role === 'teacher') {
    const classIds = await assignedClassIds(db, user);
    if (!classIds.length) query = query.eq('uploaded_by', user.id);
    else {
      const profiles = await rows(db.from('student_profiles').select('user_id').eq('school_id', user.school_id).in('class_id', classIds).limit(3000), 'document teacher students');
      const ids = [...new Set(profiles.map(x => x.user_id))];
      query = ids.length ? query.or(`related_student_id.in.(${ids.join(',')}),uploaded_by.eq.${user.id}`) : query.eq('uploaded_by', user.id);
    }
  }
  return rows(query, 'document list');
}
async function getDocument(db, user, id) {
  const docId = uuid(id, 'Document');
  const doc = await one(db.from('school_documents').select('id,school_id,storage_path,original_name,content_type,size_bytes,category,related_student_id,uploaded_by,created_at,archived_at')
    .eq('id', docId).eq('school_id', user.school_id).maybeSingle(), 'document lookup');
  if (!doc || doc.archived_at) fail(404, 'Document not found.');
  documentCategoryAllowed(user, doc.category);
  if (user.role === 'parent' || user.role === 'student') {
    if (!doc.related_student_id) fail(403, 'Family accounts can only access documents linked to a student.');
    await ensureFamilyStudent(db, user, doc.related_student_id);
  } else if (user.role === 'teacher') {
    if (doc.related_student_id) await assertDocumentStudentScope(db, user, doc.related_student_id);
    else if (doc.uploaded_by !== user.id) fail(403, 'Teachers may only download their own unlinked documents or records for assigned students.');
  }
  return doc;
}
async function handleDocumentAction(db, user, body) {
  const action = body.action;
  if (action === 'list_documents') {
    const documents = await accessibleDocumentRows(db, user);
    return { documents };
  }
  if (action === 'upload_document') {
    requireUser(user, ALL_ROLES);
    const category = textField(body.category, 'Document category', 1, 40);
    documentCategoryAllowed(user, category);
    const fileName = safeFilename(textField(body.fileName, 'File name', 1, 255));
    let dataUrl = body.fileBase64;
    if (typeof dataUrl !== 'string' || dataUrl.length < 20 || dataUrl.length > Math.ceil(MAX_DOCUMENT_BYTES * 4 / 3) + 256) {
      fail(413, 'Select a document smaller than 2 MB.');
    }
    const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
    const contentType = textField(body.contentType || (match && match[1]), 'File content type', 3, 150);
    if (!DOCUMENT_MIME.has(contentType) || (match && match[1] !== contentType && DOCUMENT_MIME.has(match[1]))) fail(415, 'File type is not supported. Allowed formats are PDF, JPG, PNG, TXT, CSV, DOCX, and XLSX.');
    const base64 = match ? match[2] : dataUrl;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 !== 0) fail(400, 'The uploaded file encoding is invalid.');
    const bytes = Buffer.from(base64, 'base64');
    if (!bytes.length || bytes.length > MAX_DOCUMENT_BYTES || bytes.toString('base64') !== base64) fail(413, 'Select a valid document smaller than 2 MB.');
    // Signature checks reduce MIME spoofing. CSV/TXT are textual; Office formats must at least be ZIP containers.
    if (contentType === 'application/pdf' && !bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) fail(415, 'The file content does not match a PDF.');
    if (contentType === 'image/png' && !bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) fail(415, 'The file content does not match a PNG image.');
    if (contentType === 'image/jpeg' && !(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) fail(415, 'The file content does not match a JPEG image.');
    if (contentType.startsWith('application/vnd.openxmlformats-officedocument') && !(bytes[0] === 0x50 && bytes[1] === 0x4b)) fail(415, 'The file content does not match a DOCX/XLSX archive.');
    let studentId = body.studentId ? uuid(body.studentId, 'Student') : null;
    if (user.role === 'student') studentId = user.id;
    if (user.role === 'parent' && !studentId) fail(400, 'Choose which linked child this document belongs to.');
    if (['student','parent'].includes(user.role) && !studentId) fail(400, 'Choose the student this document belongs to.');
    if (studentId) await assertDocumentStudentScope(db, user, studentId);
    const storageResult = await db.storage.getBucket(DOCUMENT_BUCKET);
    if (storageResult.error || !storageResult.data) fail(503, 'Private document storage is not configured. Apply the migration and confirm the private arixschool-documents bucket exists.', 'DOCUMENT_STORAGE_NOT_CONFIGURED');
    if (storageResult.data.public === true) fail(503, 'Document storage is public. Make arixschool-documents private before uploading confidential school records.', 'DOCUMENT_BUCKET_PUBLIC');
    const objectPath = `${user.school_id}/${user.id}/${crypto.randomUUID()}-${fileName}`;
    const upload = await db.storage.from(DOCUMENT_BUCKET).upload(objectPath, bytes, { contentType, upsert: false, cacheControl: '60' });
    if (upload.error) {
      console.error('[ArixSchool documents] upload failed:', upload.error.message || upload.error);
      throw new Error('Document upload failed. Check Supabase Storage configuration and bucket limits.');
    }
    const inserted = await db.from('school_documents').insert({
      school_id: user.school_id, storage_path: objectPath, original_name: fileName,
      content_type: contentType, size_bytes: bytes.length, category, related_student_id: studentId, uploaded_by: user.id
    }).select('id,original_name,content_type,size_bytes,category,related_student_id,uploaded_by,created_at').single();
    if (inserted.error) {
      await db.storage.from(DOCUMENT_BUCKET).remove([objectPath]).catch(() => {});
      console.error('[ArixSchool documents] metadata insert failed:', inserted.error.code || inserted.error.message);
      throw new Error('Document bytes uploaded but metadata could not be saved; the temporary file was removed.');
    }
    await audit(db, user, 'document_uploaded', 'school_document', inserted.data.id, { category, sizeBytes: bytes.length });
    return { document: inserted.data };
  }
  if (action === 'download_document') {
    const doc = await getDocument(db, user, body.documentId);
    const result = await db.storage.from(DOCUMENT_BUCKET).createSignedUrl(doc.storage_path, 120, { download: doc.original_name });
    if (result.error || !result.data?.signedUrl) {
      console.error('[ArixSchool documents] signed URL failed:', result.error?.message || result.error);
      throw new Error('A private download link could not be created. Check the Storage bucket and object.');
    }
    await audit(db, user, 'document_download_link_created', 'school_document', doc.id, { category: doc.category });
    return { url: result.data.signedUrl, expiresInSeconds: 120, fileName: doc.original_name };
  }
  if (action === 'archive_document') {
    const doc = await getDocument(db, user, body.documentId);
    if (user.role !== 'principal' && doc.uploaded_by !== user.id) fail(403, 'Only the principal or original uploader can archive this document.');
    const saved = await one(db.from('school_documents').update({ archived_at: new Date().toISOString() }).eq('id', doc.id).eq('school_id', user.school_id).is('archived_at', null)
      .select('id,original_name,category,archived_at').maybeSingle(), 'document archive');
    if (!saved) fail(409, 'The document was already archived. Refresh and try again.');
    await audit(db, user, 'document_archived', 'school_document', doc.id, { category: doc.category });
    return { document: saved };
  }
  fail(400, 'Unknown document action.');
}

async function handle(req, res) {
  assertPost(req);
  assertOrigin(req);
  assertSecrets();
  await rateLimit(`operations:ip:${clientIp(req)}`, 180, 60);
  const body = await parseOperationsBody(req);
  const db = getClient();
  const user = await getSessionUser(req, db);
  if (!user) fail(401, 'Please sign in to continue.', 'AUTH_REQUIRED');
  const action = String(body.action || '');

  if (action === 'bootstrap') {
    const school = await loadSchool(db, user);
    if (!school) fail(404, 'The school account could not be found.');
    return json(res, 200, { ok: true, user: { id: user.id, role: user.role, loginId: user.login_id, email: user.email, fullName: user.full_name }, school });
  }
  if (action === 'create_staff') {
    const result = await createStaff(db, user, body);
    return json(res, 201, { ok: true, ...result });
  }
  if (action === 'list_staff') {
    requireUser(user, ['principal']);
    const staff = await rows(db.from('school_users').select('id,role,login_id,email,full_name,active,created_at')
      .eq('school_id', user.school_id).in('role', STAFF_ROLES).order('created_at', { ascending: false }).limit(1000), 'staff list');
    return json(res, 200, { ok: true, staff });
  }
  if (action === 'set_staff_active') {
    requireUser(user, ['principal']);
    const staffId = uuid(body.userId, 'Staff account');
    if (typeof body.active !== 'boolean') fail(400, 'Choose whether the account should be active.');
    const saved = await one(db.from('school_users').update({ active: body.active }).eq('id', staffId).eq('school_id', user.school_id).in('role', STAFF_ROLES)
      .select('id,role,login_id,full_name,active').maybeSingle(), 'staff account update');
    if (!saved) fail(404, 'Staff account not found.');
    if (!body.active) {
      const { error } = await db.from('login_sessions').delete().eq('user_id', staffId);
      if (error) console.error('[ArixSchool operations DB] staff session invalidation failed:', error.code || error.message);
    }
    await audit(db, user, body.active ? 'staff_activated' : 'staff_deactivated', 'school_user', staffId, { role: saved.role });
    return json(res, 200, { ok: true, staff: saved });
  }
  if (action === 'lookups') {
    const data = await listReferenceData(db, user);
    return json(res, 200, { ok: true, ...data });
  }
  if (['list_documents','upload_document','download_document','archive_document'].includes(action)) {
    if (action === 'upload_document') await rateLimit(`documents:upload:user:${user.id}`, 20, 3600);
    const result = await handleDocumentAction(db, user, body);
    return json(res, action === 'upload_document' ? 201 : 200, { ok: true, ...result });
  }
  if (['list_records','create_record','update_record','archive_record','record_history'].includes(action)) {
    const result = await handleRecordAction(db, user, body);
    return json(res, action === 'create_record' ? 201 : 200, { ok: true, ...result });
  }
  if (['list_invoices','create_invoice','create_payment','list_payments','verify_payment','reject_payment','cancel_invoice'].includes(action)) {
    const result = await handleFeeAction(db, user, body);
    return json(res, action === 'create_invoice' || action === 'create_payment' ? 201 : 200, { ok: true, ...result });
  }
  if (['list_books','create_book','list_loans','issue_book','return_book','update_book_status'].includes(action)) {
    const result = await handleLibraryAction(db, user, body);
    return json(res, action === 'create_book' ? 201 : 200, { ok: true, ...result });
  }
  fail(400, 'Unknown operations action.');
}

module.exports = async function operationsHandler(req, res) {
  try { return await handle(req, res); }
  catch (error) { return sendError(res, error); }
};
