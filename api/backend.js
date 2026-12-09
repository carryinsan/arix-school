'use strict';
 const { inflateRawSync } = require('node:zlib');
 const { fail, getClient, assertSecrets, json, parseBody, assertPost, assertOrigin, clientIp, rateLimit, hashPassword, randomId, randomPassword, transcriptSignature, getSessionUser, destroySession, invalidateUserSessions, invalidateSchoolCache, requireUser, textField, validUuid, strictIsoDateTime, audit, sendError } = require('../lib/security');
const { chunkedInQuery } = require('../lib/scale-engine');
 const { notifyStudentsAndParents, notifyStudentsAndParentsDetailed, insertBatchDetailed, notifyClass, notifyUsers, notifyRoles, notifyClassTeachers, safeText } = require('../lib/notifications');
const { filterPublishedScores } = require('../lib/visibility');
const { readAttendanceMerged, readAssessmentScoresMerged, readStudentRemarksMerged, maybePruneNotificationsBackground } = require('../lib/storage-optimizer');
 function ensureUuid(value, label) { if (!validUuid(value)) fail(400, `${label} is invalid.`);
 return value;
 } function dateValue(value, label = 'Date', optional = false) { if (optional && (value === undefined || value === null || value === '')) return null;
 if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(400, `${label} must be a valid date.`);
 const date = new Date(`${value}T00:00:00Z`);
 if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) fail(400, `${label} must be a valid date.`);
 return value;
 } function numeric(value, label, min, max) { if ((typeof value !== 'string' && typeof value !== 'number') || (typeof value === 'string' &&!value.trim())) { fail(400, `${label} must be between ${min} and ${max}.`);
 } const n = Number(value);
 if (!Number.isFinite(n) || n < min || n > max) fail(400, `${label} must be between ${min} and ${max}.`);
 return Math.round(n * 100) / 100;
 } function optionalText(value, label, max) { return textField(value, label, 1, max, true);
 } async function queryRows(query, label) { const { data, error } = await query;
 if (error) { console.error(`[ArixSchool DB] ${label}:`, error.code || error.message);
 throw new Error(`${label} failed`);
 } return data || [];
 }
 async function queryRowsOptional(query, label) { try { const { data, error } = await query; if (error) { console.error(`[ArixSchool DB optional] ${label}:`, error.code || error.message); return []; } return data || []; } catch (err) { console.error(`[ArixSchool DB optional] ${label}:`, err && err.message ? err.message : err); return []; } }
 async function queryInChunks(buildQuery, rawIds, label, chunkSize = 80) { const ids = [...new Set((rawIds || []).filter(Boolean))]; if (!ids.length) return []; if (ids.length <= chunkSize) return queryRows(buildQuery(ids), label); const batches = []; for (let i = 0; i < ids.length; i += chunkSize) batches.push(queryRows(buildQuery(ids.slice(i, i + chunkSize)), label)); return (await Promise.all(batches)).flat(); } async function queryAllPages(queryFactory, label, maxRows = 50000) { const pageSize = 1000;
 const all = [];
 for (let from = 0;
 from < maxRows;
 from += pageSize) { const to = Math.min(from + pageSize - 1, maxRows - 1);
 const page = await queryRows(queryFactory().range(from, to), label);
 all.push(...page);
 if (page.length < pageSize) return all;
 } fail(413, `This class has too many ${label} to prepare a complete report in one request. Narrow the school records or contact your administrator.`);
 } async function queryOne(query, label) { const { data, error } = await query;
 if (error) { console.error(`[ArixSchool DB] ${label}:`, error.code || error.message);
 throw new Error(`${label} failed`);
 } return data;
 } async function classExists(db, user, classId) { ensureUuid(classId, 'Class');
 const row = await queryOne(db.from('school_classes').select('id,name,section,school_id').eq('id',classId).eq('school_id', user.school_id).maybeSingle(), 'class lookup');
 if (!row) fail(404, 'That class could not be found in this school.');
 return row;
 } async function teacherHasClassRole(db, user, classId) { const row = await queryOne(db.from('teacher_class_assignments').select('id').eq('school_id',user.school_id).eq('class_id', classId).eq('teacher_id', user.id).maybeSingle(), 'class permission lookup');
 return Boolean(row);
 } async function teacherHasSubjectRole(db, user, classId, subjectId) { if (!subjectId) return false;
 const row = await queryOne(db.from('school_subjects').select('id').eq('school_id',user.school_id).eq('class_id', classId).eq('id', subjectId).eq('teacher_id', user.id).maybeSingle(), 'subject permission lookup');
 return Boolean(row);
 } async function teacherCanEditClass(db, user, classId) { if (user.role === 'principal') return true;
 if (user.role !== 'teacher') return false;
 const rows = await queryRowsOptional(db.from('teacher_edit_permissions').select('can_edit').eq('school_id', user.school_id).eq('class_id', classId).eq('teacher_id', user.id).limit(1), 'teacher edit permission');
 return rows[0]?.can_edit === true;
 } async function assertCanEditClass(db, user, classId, subjectId = null) { const cls = await classExists(db, user, classId);
 if (user.role === 'principal') return cls;
 requireUser(user, ['teacher']);
 const isClassTeacher = await teacherHasClassRole(db, user, classId);
 let hasTeachingAssignment = isClassTeacher;
 if (subjectId) { hasTeachingAssignment = hasTeachingAssignment || await teacherHasSubjectRole(db, user, classId, subjectId);
 } else if (!hasTeachingAssignment) { const subject = await queryOne(db.from('school_subjects').select('id') .eq('school_id', user.school_id).eq('class_id', classId).eq('teacher_id', user.id) .limit(1).maybeSingle(), 'teacher class edit assignment');
 hasTeachingAssignment = Boolean(subject);
 } if (!hasTeachingAssignment) fail(403, 'You are not assigned to this class or subject.');
 if (!(await teacherCanEditClass(db, user, classId))) { fail(403, 'Editing is not enabled for your account in this class. Ask your principal to grant edit access.');
 } return cls;
 } async function linkedParentStudentIds(db, user) {
 if (user.role !== 'parent') return [];
 const links = await queryRows(db.from('parent_student_links').select('student_id').eq('school_id', user.school_id).eq('parent_id', user.id).limit(50), 'parent linked students');
 return [...new Set(links.map(l => l.student_id).filter(Boolean))];
 }
 async function assertClassRead(db, user, classId) { const cls = await classExists(db, user, classId);
 if (user.role === 'principal') return cls;
 if (user.role === 'student') { const profile = await queryOne(db.from('student_profiles').select('class_id').eq('school_id',user.school_id).eq('user_id', user.id).maybeSingle(), 'student class lookup');
 if (!profile || profile.class_id !== classId) fail(403, 'You do not have access to that class.');
 return cls;
 } if (user.role === 'parent') {
 const linkedIds = await linkedParentStudentIds(db, user);
 if (!linkedIds.length) fail(403, 'You do not have access to that class.');
 const profs = await queryRows(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).in('user_id', linkedIds).limit(50), 'parent class lookup');
 if (!profs.some(p => p.class_id === classId)) fail(403, 'You do not have access to that class.');
 return cls;
 } if (user.role === 'teacher') { const [classRole, subjectRows] = await Promise.all([ teacherHasClassRole(db, user, classId), queryRows(db.from('school_subjects').select('id').eq('school_id', user.school_id).eq('class_id',classId).eq('teacher_id', user.id).limit(100), 'subject access lookup') ]);
 if (!classRole && subjectRows.length === 0) fail(403, 'That class is not allocated to your account.');
 return cls;
 } fail(403, 'You do not have access to that class.');
 } async function assertCanTeachClass(db, user, classId, subjectId = null, classTeacherOnly = false,subjectTeacherOnly = false) { const cls = await classExists(db, user, classId);
 if (user.role === 'principal') return cls;
 requireUser(user, ['teacher']);
 const isClassTeacher = await teacherHasClassRole(db, user, classId);
 if (classTeacherOnly) { if (!isClassTeacher) fail(403, 'This action is available to the teacher appointed to the class.');
 } else if (subjectTeacherOnly) { if (!(await teacherHasSubjectRole(db, user, classId, subjectId))) fail(403, 'You are not the appointed teacher for this subject.');
 } else if (!isClassTeacher && !(await teacherHasSubjectRole(db, user, classId, subjectId))) { fail(403, 'You are not assigned to this class or subject.');
 } return cls;
 } async function accessibleClassIds(db, user) { if (user.role === 'principal') { const classes = await queryRows(db.from('school_classes').select('id').eq('school_id',user.school_id).limit(1000), 'class list');
 return classes.map(x => x.id);
 } if (user.role === 'student') { const profile = await queryOne(db.from('student_profiles').select('class_id').eq('school_id',user.school_id).eq('user_id', user.id).maybeSingle(), 'student class lookup');
 return profile ? [profile.class_id] : [];
 } if (user.role === 'parent') {
 const linkedIds = await linkedParentStudentIds(db, user);
 if (!linkedIds.length) return [];
 const profiles = await queryRows(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).in('user_id', linkedIds).limit(50), 'parent class list');
 return [...new Set(profiles.map(x => x.class_id).filter(Boolean))];
 } if (user.role === 'teacher') { const [classAssignments, subjects] = await Promise.all([ queryRows(db.from('teacher_class_assignments').select('class_id').eq('school_id',user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher class assignments'), queryRows(db.from('school_subjects').select('class_id').eq('school_id', user.school_id).eq('teacher_id',user.id).limit(1000), 'teacher subject assignments') ]);
 return [...new Set([...classAssignments.map(x => x.class_id), ...subjects.map(x => x.class_id)])];
 } return [];
 } async function getStudentProfile(db, user) { return queryOne(db.from('student_profiles').select('user_id,school_id,class_id,roll_no,archived_roll_no,address,mobile,house,date_of_birth,created_at').eq('school_id', user.school_id).eq('user_id',user.id).maybeSingle(), 'student profile');
 } async function listStudents(db, user, classId = null, studentId = null) {
 requireUser(user, ['principal', 'teacher', 'student', 'parent']);
 if (user.role === 'student') studentId = user.id;
 let allowedIds = null;
 let parentLinkedIds = null;
 if (user.role === 'parent') {
   parentLinkedIds = await linkedParentStudentIds(db, user);
   if (!parentLinkedIds.length) return [];
   if (studentId && !parentLinkedIds.includes(studentId)) fail(403, 'That student is not linked to your family account.');
 }
 if (user.role === 'teacher') { allowedIds = await accessibleClassIds(db, user);
 if (classId && !allowedIds.includes(classId)) fail(403, 'That class is not allocated to your account.');
 } if (classId) await assertClassRead(db, user, classId);
 if (studentId && !validUuid(studentId)) fail(400, 'Student ID is invalid.');
 if (studentId && user.role === 'teacher') { const targetProfile = await queryOne(db.from('student_profiles').select('class_id').eq('school_id',user.school_id).eq('user_id', studentId).maybeSingle(), 'student scope validation');
 if (!targetProfile || !allowedIds.includes(targetProfile.class_id)) fail(403, 'That student is not in an allocated class.');
 if (classId && targetProfile.class_id !== classId) fail(403, 'That student does not belong to the selected class.');
 } let profileQuery = db.from('student_profiles').select('user_id,school_id,class_id,roll_no,archived_roll_no,address,mobile,house,date_of_birth,created_at').eq('school_id', user.school_id).limit(1000);
 if (classId) profileQuery = profileQuery.eq('class_id', classId);
 if (studentId) profileQuery = profileQuery.eq('user_id', studentId);
 else if (user.role === 'parent') profileQuery = profileQuery.in('user_id', parentLinkedIds);
 else if (user.role === 'teacher') profileQuery = allowedIds.length ? profileQuery.in('class_id',allowedIds) : null;
 else if (user.role !== 'principal') profileQuery = null;
 const profiles = profileQuery ? await queryRows(profileQuery, 'student profiles') : [];
 const ids = profiles.map(p => p.user_id);
 if (!ids.length) return [];
 let users = await queryInChunks(chunk => db.from('school_users').select('id,login_id,full_name,created_at,active').eq('school_id',user.school_id).eq('role', 'student').in('id', chunk).limit(200), ids, 'student list');
 users.sort((a, b) => String(a.full_name || '').localeCompare(String(b.full_name || '')));
 if (user.role === 'teacher') users = users.filter(u => u.active);
 const classIdsForStudents = [...new Set(profiles.map(p => p.class_id).filter(Boolean))];
 const classes = await queryInChunks(chunk => db.from('school_classes').select('id,name,section').eq('school_id',user.school_id).in('id', chunk).limit(200), classIdsForStudents, 'student class names');
 const profileById = new Map(profiles.map(p => [p.user_id, p]));
 const classById = new Map(classes.map(c => [c.id, c]));
 return users.map(u => ({ ...u, profile: profileById.get(u.id), class:classById.get(profileById.get(u.id)?.class_id) || null }));
 } async function listClasses(db, user) { const ids = await accessibleClassIds(db, user);
 if (!ids.length) return [];
 let classQuery = db.from('school_classes').select('id,name,section,created_at').eq('school_id',user.school_id).order('name').limit(1000);
 classQuery = user.role === 'principal' ? classQuery : classQuery.in('id', ids);
 const classes = await queryRows(classQuery, 'classes');
 const classIds = classes.map(c => c.id);
 if (!classIds.length) return [];
 const [subjects, assignments, teachers] = await Promise.all([ queryRows(db.from('school_subjects').select('id,class_id,name,teacher_id,display_order').eq('school_id',user.school_id).in('class_id', classIds).order('display_order').order('name').limit(2000), 'subjects'), queryRows(db.from('teacher_class_assignments').select('class_id,teacher_id').eq('school_id',user.school_id).in('class_id', classIds).limit(2000), 'class assignments'), queryRows(db.from('school_users').select('id,full_name,login_id').eq('school_id',user.school_id).eq('role', 'teacher').limit(1000), 'teachers') ]);
 const teacherById = new Map(teachers.map(t => [t.id, t]));
 return classes.map(c => ({ ...c, subjects: subjects.filter(s => s.class_id === c.id).map(s => ({ ...s, teacher:teacherById.get(s.teacher_id) || null })), teachers: assignments.filter(a => a.class_id === c.id).map(a =>teacherById.get(a.teacher_id)).filter(Boolean) }));
 } async function insertTeacher(db, user, fullName) { for (let i = 0;
 i < 4;
 i++) { const loginId = randomId('TCH-', 7);
 const password = randomPassword(18);
 const hash = await hashPassword(password);
 const { data, error } = await db.from('school_users').insert({ school_id: user.school_id, role:'teacher', login_id: loginId, full_name: fullName, password_salt: hash.password_salt, password_hash:hash.password_hash }).select('id,login_id,full_name,created_at').single();
 if (!error) { await audit(db, user, 'teacher_created', 'school_user', data.id, { loginId });
 return { teacher: data, credentials: { loginId, password } };
 } if (error.code !== '23505') { console.error('[ArixSchool DB] teacher insert:', error.code ||error.message);
 throw new Error('teacher creation failed');
 } } fail(503, 'Could not generate a unique teacher ID. Please try again.');
 } async function createStudent(db, user, body) { const classId = ensureUuid(body.classId, 'Class');
 const cls = await assertCanTeachClass(db, user, classId, null, user.role === 'teacher');
 const fullName = textField(body.fullName, 'Student name', 1, 120);
 const address = optionalText(body.address, 'Address', 500) || '';
 const mobile = optionalText(body.mobile, 'Mobile number', 32) || '';
 const house = optionalText(body.house, 'House', 60) || '';
 const rollNo = optionalText(body.rollNo, 'Roll number', 40) || '';
 const dateOfBirth = dateValue(body.dateOfBirth, 'Date of birth', true);
 if (dateOfBirth && dateOfBirth > new Date().toISOString().slice(0, 10)) fail(400, 'Date of birth cannot be in the future.');
 if (rollNo) { const rollRows = await queryRows(db.from('student_profiles').select('roll_no').eq('school_id',user.school_id).eq('class_id', classId).limit(2000), 'roll number duplicate check');
 if (rollRows.some(r => String(r.roll_no || '').trim().toLowerCase() === rollNo.toLowerCase())) fail(409,`Roll number ${rollNo} already exists in ${cls.name}${cls.section ? ` · ${cls.section}` : ''}.`);
 } for (let i = 0;
 i < 4;
 i++) { const loginId = randomId('ARX-STU-', 6);
 const password = randomPassword(18);
 const hashed = await hashPassword(password);
 const { data, error } = await db.rpc('create_student_account', { p_school_id: user.school_id, p_class_id: classId, p_created_by: user.id, p_login_id: loginId, p_full_name: fullName, p_password_salt: hashed.password_salt, p_password_hash: hashed.password_hash, p_address: address, p_mobile: mobile, p_house: house, p_date_of_birth: dateOfBirth, p_roll_no: rollNo });
 if (error) { console.error('[ArixSchool DB] student creation:', error.code || error.message);
 throw new Error('student creation failed');
 } if (data && data.ok) { await audit(db, user, 'student_created', 'student', data.user_id, { classId, loginId, rollNo: rollNo ||null });
 return { student: { id: data.user_id, loginId, fullName, classId, className: cls.name, section:cls.section, rollNo }, credentials: { loginId, password } };
 } if (data && data.error === 'credential_conflict') continue;
 if (data && data.error === 'duplicate_roll') fail(409, `Roll number ${rollNo} already exists in this class.`);
 fail(400, 'Student could not be created. Check the class and student details.');
 } fail(503, 'Could not generate a unique student ID. Please try again.');
 } function xmlUnescape(value) { return String(value || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g,'"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
 } function csvRows(text) { const rows = [];
 let row = [], field = '', quoted = false;
 text = String(text || '').replace(/^\uFEFF/, '');
 for (let i = 0;
 i < text.length;
 i++) { const ch = text[i];
 if (quoted) { if (ch === '"' && text[i + 1] === '"') { field += '"';
 i++;
 } else if (ch === '"') quoted = false;
 else field += ch;
 } else if (ch === '"' && field.length === 0) quoted = true;
 else if (ch === ',') { row.push(field);
 field = '';
 } else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++;
 row.push(field);
 field = '';
 if (row.some(v => String(v).trim() !== '')) rows.push(row);
 row = [];
 } else field += ch;
 } row.push(field);
 if (row.some(v => String(v).trim() !== '')) rows.push(row);
 if (quoted) fail(400, 'The CSV file contains an unfinished quoted field.');
 return rows;
 } function zipFileEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    fail(400, 'The Excel workbook is invalid.');
  }

  const eocdSignature = 0x06054b50;
  const minimumEocdOffset = Math.max(0, buffer.length - 22 - 0xffff);
  let eocd = -1;

  // The EOCD may be followed by a ZIP comment, so only accept a signature
  // whose declared comment length reaches the exact end of this upload.
  for (let offset = buffer.length - 22; offset >= minimumEocdOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== eocdSignature) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === buffer.length) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0 || eocd + 22 > buffer.length) {
    fail(400, 'The Excel workbook is invalid.');
  }

  const diskNumber = buffer.readUInt16LE(eocd + 4);
  const centralDirectoryDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralDirectorySize = buffer.readUInt32LE(eocd + 12);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const centralDirectoryStart = cursor;
  const centralDirectoryEnd = cursor + centralDirectorySize;

  // Multi-disk ZIPs and inconsistent directory metadata are not supported.
  if (
    diskNumber !== 0 ||
    centralDirectoryDisk !== 0 ||
    entriesOnDisk !== entryCount ||
    entryCount < 1 ||
    entryCount > 2000 ||
    cursor >= eocd ||
    centralDirectoryEnd !== eocd
  ) {
    fail(400, 'The Excel workbook is invalid.');
  }

  const entries = new Map();
  const seenNames = new Set();
  let totalUnpacked = 0;

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > centralDirectoryEnd || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      fail(400, 'The Excel workbook is invalid.');
    }

    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const packed = buffer.readUInt32LE(cursor + 20);
    const unpacked = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const entryEnd = cursor + 46 + nameLength + extraLength + commentLength;

    if (entryEnd > centralDirectoryEnd || nameLength < 1) {
      fail(400, 'The Excel workbook is invalid.');
    }

    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    const segments = name.split('/');
    if (
      !name ||
      name.includes('\0') ||
      name.startsWith('/') ||
      name.includes('\\') ||
      /^[A-Za-z]:/.test(name) ||
      segments.some((segment) => segment === '..') ||
      /(^|\/)\.\.(?:\/|$)/.test(name) ||
      seenNames.has(name)
    ) {
      fail(400, 'The Excel file contains an unsafe or duplicate archive path.');
    }
    seenNames.add(name);

    cursor = entryEnd;
    totalUnpacked += unpacked;
    if (
      (flags & 0x0001) !== 0 ||
      unpacked > 4 * 1024 * 1024 ||
      totalUnpacked > 8 * 1024 * 1024 ||
      localOffset + 30 > buffer.length ||
      localOffset >= centralDirectoryStart ||
      buffer.readUInt32LE(localOffset) !== 0x04034b50
    ) {
      fail(400, 'The Excel workbook is too large or invalid.');
    }

    const localFlags = buffer.readUInt16LE(localOffset + 6);
    const localMethod = buffer.readUInt16LE(localOffset + 8);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const localNameStart = localOffset + 30;
    const dataOffset = localNameStart + localNameLength + localExtraLength;
    const localName = buffer.toString('utf8', localNameStart, localNameStart + localNameLength);

    if (
      localName !== name ||
      localFlags !== flags ||
      localMethod !== method ||
      dataOffset + packed > centralDirectoryStart ||
      dataOffset + packed > buffer.length
    ) {
      fail(400, 'The Excel workbook is incomplete or invalid.');
    }

    const compressed = buffer.subarray(dataOffset, dataOffset + packed);
    let content;
    try {
      if (method === 0) {
        content = Buffer.from(compressed);
      } else if (method === 8) {
        content = inflateRawSync(compressed, { maxOutputLength: 4 * 1024 * 1024 });
      } else {
        content = null;
      }
    } catch {
      fail(400, 'The Excel workbook could not be read.');
    }
    if (!content || content.length !== unpacked) {
      fail(400, 'This Excel compression format is not supported. Save the workbook as a standard .xlsx file and retry.');
    }
    entries.set(name, content.toString('utf8'));
  }

  if (cursor !== centralDirectoryEnd) {
    fail(400, 'The Excel workbook is invalid.');
  }
  return entries;
}
function xlsxRows(buffer) { const files = zipFileEntries(buffer);
 const workbook = files.get('xl/workbook.xml');
 const rels = files.get('xl/_rels/workbook.xml.rels');
 if (!workbook || !rels) fail(400, 'The Excel workbook is missing its worksheet.');
 const firstSheet = workbook.match(/<sheet\b[^>]*\br:id="([^"]+)"/);
 if (!firstSheet) fail(400, 'The Excel workbook has no worksheet.');
 let target = '';
 for (const match of rels.matchAll(/<Relationship\b([^>]*)\/?\s*>/g)) { const attrs = match[1], id = attrs.match(/\bId="([^"]+)"/), dest = attrs.match(/\bTarget="([^"]+)"/);
 if (id && dest && id[1] === firstSheet[1]) { target = xmlUnescape(dest[1]);
 break;
 } } if (!target) fail(400, 'The first Excel worksheet could not be found.');
 const sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
 const sheet = files.get(sheetPath.replace(/\/+/g, '/'));
 if (!sheet) fail(400, 'The first Excel worksheet could not be read.');
 const shared = [];
 const sharedXml = files.get('xl/sharedStrings.xml') || '';
 for (const m of sharedXml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)) { const pieces = [...m[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(x => xmlUnescape(x[1]));
 shared.push(pieces.join(''));
 } const rows = [];
 const cellValue = (type, cell) => { if (type === 'inlineStr') return [...cell.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(x => xmlUnescape(x[1])).join('');
 const v = cell.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
 if (!v) return '';
 const raw = xmlUnescape(v[1]);
 if (type === 's') return shared[Number(raw)] ?? '';
 if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
 return raw;
 };
 for (const rm of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) { const row = [];
 for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:>([\s\S]*?)<\/c>|\s*\/>)/g)) { const attrs = cm[1], content = cm[2] || '';
 const address = attrs.match(/\br="([A-Z]+)\d+"/i), t = attrs.match(/\bt="([^"]+)"/);
 if (!address) continue;
 let col = 0;
 for (const ch of address[1].toUpperCase()) col = col * 26 + ch.charCodeAt(0) - 64;
 row[col - 1] = cellValue(t?.[1] || '', content);
 } rows.push(row.map(v => v == null ? '' : String(v)));
 } return rows;
 } function normalizedHeader(value) { return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
 } function parseExcelDate(value) { const raw = String(value == null ? '' : value).trim();
 if (!raw) return { value: null, error: null };
 let out = raw;
 if (/^\d+(?:\.\d+)?$/.test(raw) && Number(raw) >= 20000 && Number(raw) <= 80000) { const d = new Date(Date.UTC(1899, 11, 30) + Math.round(Number(raw) * 86400000));
 out =d.toISOString().slice(0, 10);
 } else if (/^\d{1,2}[/-]\d{1,2}[/-]\d{4}$/.test(raw)) { const [dd, mm, yyyy] = raw.split(/[/-]/);
 out = `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
 } try { return { value: dateValue(out, 'Date of birth', true), error: null };
 } catch { return { value: null, error: 'DOB must be a valid date (DD/MM/YYYY or YYYY-MM-DD).' };
 } } function rosterHeaderIndex(headers, aliases) { const targets = new Set(aliases.map(normalizedHeader));
 return headers.findIndex(h => targets.has(normalizedHeader(h)));
 } async function dashboard(db, user) { const school = await queryOne(db.from('schools').select('id,school_code,name,created_at').eq('id',user.school_id).single(), 'school');
 if (user.role === 'student') { const profile = await getStudentProfile(db, user);
 if (!profile) fail(404, 'Student profile was not found. Contact the school office.');
 const [hotAttendance, hotScores, hotRemarks, classRow] = await Promise.all([ queryRows(db.from('attendance').select('attendance_date,status').eq('school_id',user.school_id).eq('student_id', user.id).order('attendance_date', { ascending: false }).limit(500), 'student attendance'), queryRows(db.from('assessment_scores').select('*').eq('school_id', user.school_id).eq('student_id', user.id).order('created_at', { ascending: false}).limit(500), 'student scores').then(filterPublishedScores), queryRows(db.from('student_remarks').select('id,category,note,assessment_id,created_at').eq('school_id',user.school_id).eq('student_id', user.id).order('created_at', { ascending: false }).limit(300), 'student remarks'), (profile.class_id ? queryOne(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).eq('id',profile.class_id).maybeSingle(), 'student class') : Promise.resolve(null)) ]);
 const [attendance, scores, remarks] = await Promise.all([
   readAttendanceMerged(db, user.school_id, hotAttendance, { studentId: user.id, classId: profile.class_id || null, limit: 500 }),
   readAssessmentScoresMerged(db, user.school_id, hotScores, { studentId: user.id, classId: profile.class_id || null, limit: 500 }).then(filterPublishedScores),
   readStudentRemarksMerged(db, user.school_id, hotRemarks, { studentId: user.id, classId: profile.class_id || null, limit: 300 })
 ]);
 const assessmentIds = [...new Set([...scores.map(s => s.assessment_id), ...remarks.map(r =>r.assessment_id).filter(Boolean)])];
 const assessments = assessmentIds.length ? await queryRows(db.from('assessments').select('id,name,assessment_type,assessment_date,total_marks,subject_id').eq('school_id', user.school_id).in('id',assessmentIds).limit(500), 'student assessments') : [];
 const subjectIds = [...new Set(assessments.map(a => a.subject_id))];
 const subjects = subjectIds.length ? await queryRows(db.from('school_subjects').select('id,name').eq('school_id', user.school_id).in('id',subjectIds).limit(500), 'student subjects') : [];
 const assessmentById = new Map(assessments.map(a => [a.id, { ...a, subject: subjects.find(s => s.id ===a.subject_id)?.name || 'Subject' }]));
  const [unreadRes, loansRes, feesRes] = await Promise.all([
    db.from('user_notifications').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('user_id', user.id).eq('is_read', false).then(r => r.count || 0).catch(() => 0),
    db.from('library_loans').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('student_id', user.id).is('returned_at', null).then(r => r.count || 0).catch(() => 0),
    db.from('fee_invoices').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('student_id', user.id).in('status', ['unpaid', 'partial', 'overdue']).then(r => r.count || 0).catch(() => 0)
  ]);
  return { school, role: user.role, profile: { ...profile, class: classRow }, counts: { attendanceDays: attendance.length, assessments: scores.length, unreadNotifications: unreadRes, activeLibraryLoans: loansRes, pendingFeeInvoices: feesRes }, attendance, scores: scores.map(s => ({ ...s, assessment: assessmentById.get(s.assessment_id) || null })), assessments: assessments.map(a => ({ ...a, subject: subjects.find(s => s.id === a.subject_id)?.name || 'Subject' })), remarks: remarks.map(r => ({ ...r, assessment: assessmentById.get(r.assessment_id) || null })) };
 }
 if (user.role === 'parent') {
   const children = await listStudents(db, user);
   const childIds = children.map(c => c.id);
   const [hotAttRows, hotScoreRows, hotRemarkRows, loanRows, feeRows, unreadCount] = await Promise.all([
     childIds.length ? queryRows(db.from('attendance').select('student_id,status,attendance_date').eq('school_id', user.school_id).in('student_id', childIds).order('attendance_date', { ascending: false }).limit(1000), 'parent child attendance') : [],
     childIds.length ? queryRows(db.from('assessment_scores').select('*').eq('school_id', user.school_id).in('student_id', childIds).limit(1000), 'parent child scores').then(filterPublishedScores) : [],
     childIds.length ? queryRows(db.from('student_remarks').select('student_id,category,note,created_at').eq('school_id', user.school_id).in('student_id', childIds).order('created_at', { ascending: false }).limit(200), 'parent child remarks') : [],
     childIds.length ? db.from('library_loans').select('student_id,due_date,returned_at').eq('school_id', user.school_id).in('student_id', childIds).is('returned_at', null).limit(200).then(r => r.data || []).catch(() => []) : [],
     childIds.length ? db.from('fee_invoices').select('student_id,status,amount,discount_amount').eq('school_id', user.school_id).in('student_id', childIds).in('status', ['unpaid', 'partial', 'overdue']).limit(200).then(r => r.data || []).catch(() => []) : [],
     db.from('user_notifications').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('user_id', user.id).eq('is_read', false).then(r => r.count || 0).catch(() => 0)
   ]);
   const [attRows, scoreRows, remarkRows] = childIds.length ? await Promise.all([
     readAttendanceMerged(db, user.school_id, hotAttRows, { studentIds: childIds, limit: 1000 }),
     readAssessmentScoresMerged(db, user.school_id, hotScoreRows, { studentIds: childIds, limit: 1000 }).then(filterPublishedScores),
     readStudentRemarksMerged(db, user.school_id, hotRemarkRows, { studentIds: childIds, limit: 200 })
   ]) : [[], [], []];
   const aIds = [...new Set(scoreRows.map(s => s.assessment_id).filter(Boolean))];
   const assessRows = aIds.length ? await queryRows(db.from('assessments').select('id,total_marks').eq('school_id', user.school_id).in('id', aIds).limit(500), 'parent child assessments') : [];
   const totalByAssess = new Map(assessRows.map(a => [a.id, Number(a.total_marks)]));
   const enrichedChildren = children.map(c => {
     const cAtt = attRows.filter(a => a.student_id === c.id);
     const attended = cAtt.filter(a => ['present', 'late'].includes(a.status)).length;
     const attendanceRate = cAtt.length ? Math.round((attended / cAtt.length) * 100) : null;
     const cScores = scoreRows.filter(s => s.student_id === c.id && totalByAssess.get(s.assessment_id) > 0);
     const averageScore = cScores.length ? Math.round(cScores.reduce((sum, s) => sum + (Number(s.obtained_marks) / totalByAssess.get(s.assessment_id)) * 100, 0) / cScores.length) : null;
     const cRemarks = remarkRows.filter(r => r.student_id === c.id);
     const cLoans = loanRows.filter(l => l.student_id === c.id);
     const cFees = feeRows.filter(f => f.student_id === c.id);
     return {
       ...c,
       summary: {
         attendanceRate,
         attendanceDays: cAtt.length,
         latestAttendance: cAtt[0] || null,
         averageScore,
         assessmentsCount: cScores.length,
         remarksCount: cRemarks.length,
         latestRemark: cRemarks[0] || null,
         activeLibraryLoans: cLoans.length,
         pendingFeeInvoices: cFees.length
       }
     };
   });
   return { school, role: 'parent', children: enrichedChildren, counts: { children: enrichedChildren.length, unreadNotifications: unreadCount } };
 }
 requireUser(user, ['principal', 'teacher']);
 const classIds = await accessibleClassIds(db, user);
 const isPrincipal = user.role === 'principal';
 const [classCount, teacherCount, studentCount, assessmentCount, attendanceCount, presentCount, classes] =await Promise.all([ isPrincipal ? db.from('school_classes').select('id', { count: 'exact', head: true }).eq('school_id',user.school_id) : Promise.resolve({ count: classIds.length, error: null }), isPrincipal ? db.from('school_users').select('id', { count: 'exact', head: true }).eq('school_id',user.school_id).eq('role', 'teacher') : Promise.resolve({ count: null, error: null }), (isPrincipal ? db.from('school_users').select('id', { count: 'exact', head: true }).eq('school_id',user.school_id).eq('role', 'student') : (classIds.length ? db.from('student_profiles').select('user_id', { count: 'exact', head: true }).eq('school_id', user.school_id).in('class_id', classIds) : Promise.resolve({ count: 0, error: null }))), (isPrincipal ? db.from('assessments').select('id', { count: 'exact', head: true }).eq('school_id',user.school_id) : (classIds.length ? db.from('assessments').select('id', { count: 'exact', head: true}).eq('school_id', user.school_id).in('class_id', classIds) : Promise.resolve({ count: 0, error: null }))), (classIds.length ? db.from('attendance').select('id', { count: 'exact', head: true }).eq('school_id',user.school_id).eq('attendance_date', new Date().toISOString().slice(0,10)).in('class_id', classIds) :Promise.resolve({ count: 0, error: null })), (classIds.length ? db.from('attendance').select('id', { count: 'exact', head: true }).eq('school_id',user.school_id).eq('attendance_date', new Date().toISOString().slice(0,10)).eq('status','present').in('class_id', classIds) : Promise.resolve({ count:0, error: null })), listClasses(db, user) ]);
 for (const r of [classCount, teacherCount, studentCount, assessmentCount, attendanceCount, presentCount]) if (r.error) throw new Error('dashboard count failed');
 const staffUnread = await Promise.resolve(db.from('user_notifications').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('user_id', user.id).eq('is_read', false)).then(r => r.count || 0).catch(() => 0);
 return { school, role: user.role, counts: { classes: classCount.count ?? 0, teachers: teacherCount.count ??null, students: studentCount.count ?? 0, assessments: assessmentCount.count ?? 0, todayMarked:attendanceCount.count ?? 0, todayPresent: presentCount.count ?? 0, unreadNotifications: staffUnread }, classes };
 } async function records(db, user, body) {
 requireUser(user, ['principal', 'teacher', 'student', 'parent']);
 let classId = body.classId ? ensureUuid(body.classId, 'Class') : null;
 let studentId = body.studentId ? ensureUuid(body.studentId, 'Student') : null;
 let classIds;
 let parentLinkedIds = null;
 if (user.role === 'student') { studentId = user.id;
 classIds = await accessibleClassIds(db, user);
 } else if (user.role === 'parent') {
 parentLinkedIds = await linkedParentStudentIds(db, user);
 if (!parentLinkedIds.length) return { attendance: [], assessments: [], scores: [], remarks: [], students: [] };
 if (studentId && !parentLinkedIds.includes(studentId)) fail(403, 'That student is not linked to your family account.');
 classIds = await accessibleClassIds(db, user);
 if (classId && !classIds.includes(classId)) fail(403, 'That class is not linked to your family account.');
 } else if (user.role === 'teacher') { classIds = await accessibleClassIds(db, user);
 if (classId && !classIds.includes(classId)) fail(403, 'That class is not allocated to your account.');
 if (studentId) { const p = await queryOne(db.from('student_profiles').select('class_id').eq('school_id',user.school_id).eq('user_id', studentId).maybeSingle(), 'student access');
 if (!p || !classIds.includes(p.class_id)) fail(403, 'That student is not in an allocated class.');
 } } else { classIds = await accessibleClassIds(db, user);
 } if (classId) await assertClassRead(db, user, classId);
 const useClassIds = classId ? [classId] : classIds;
 let attendanceQuery = db.from('attendance').select('id,class_id,student_id,attendance_date,status,remarks,marked_by,created_at').eq('school_id', user.school_id).order('attendance_date', { ascending: false}).limit(500);
 let assessmentQuery = db.from('assessments').select('id,class_id,subject_id,assessment_type,name,assessment_date,total_marks,created_by,created_at').eq('school_id', user.school_id).order('assessment_date', { ascending: false }).limit(300);
 let scoresQuery = db.from('assessment_scores').select('*').eq('school_id', user.school_id).order('created_at', { ascending: false}).limit(1000);
 let remarksQuery = db.from('student_remarks').select('id,class_id,student_id,category,note,assessment_id,created_by,created_at').eq('school_id', user.school_id).order('created_at', { ascending: false }).limit(500);
 if (studentId) { attendanceQuery = attendanceQuery.eq('student_id', studentId);
 scoresQuery = scoresQuery.eq('student_id', studentId);
 remarksQuery = remarksQuery.eq('student_id', studentId);
 const profile = await queryOne(db.from('student_profiles').select('class_id').eq('school_id',user.school_id).eq('user_id', studentId).maybeSingle(), 'student profile lookup');
 if (profile) assessmentQuery = assessmentQuery.eq('class_id', profile.class_id);
 } else if (user.role === 'parent') {
 attendanceQuery = attendanceQuery.in('student_id', parentLinkedIds);
 scoresQuery = scoresQuery.in('student_id', parentLinkedIds);
 remarksQuery = remarksQuery.in('student_id', parentLinkedIds);
 assessmentQuery = useClassIds.length ? assessmentQuery.in('class_id', useClassIds) : assessmentQuery.eq('id', '00000000-0000-0000-0000-000000000000');
 } else if (useClassIds.length) { attendanceQuery = attendanceQuery.in('class_id', useClassIds);
 assessmentQuery = assessmentQuery.in('class_id', useClassIds);
 scoresQuery = scoresQuery.in('class_id', useClassIds);
 remarksQuery = remarksQuery.in('class_id', useClassIds);
 } else { return { attendance: [], assessments: [], scores: [], remarks: [], students: [] };
 } const from = body.from ? dateValue(body.from, 'Start date') : null;
 const to = body.to ? dateValue(body.to, 'End date') : null;
 if (from && to && from > to) fail(400, 'Start date must be before end date.');
 if (from) { attendanceQuery = attendanceQuery.gte('attendance_date', from);
 assessmentQuery =assessmentQuery.gte('assessment_date', from);
 } if (to) { attendanceQuery = attendanceQuery.lte('attendance_date', to);
 assessmentQuery =assessmentQuery.lte('assessment_date', to);
 } const [hotAttendance, rawAssessments, hotRawScores, hotRemarks, students] = await Promise.all([ queryRows(attendanceQuery, 'attendance records'), queryRows(assessmentQuery, 'assessment records'), queryRows(scoresQuery, 'score records'), queryRows(remarksQuery, 'remark records'), listStudents(db, user, classId, studentId) ]);
 const [attendance, rawScores, remarks] = await Promise.all([
   readAttendanceMerged(db, user.school_id, hotAttendance, { classId: classId || null, classIds: !classId && useClassIds.length ? useClassIds : null, studentId: studentId || null, studentIds: parentLinkedIds || null, fromDate: from, toDate: to, limit: 500 }),
   readAssessmentScoresMerged(db, user.school_id, hotRawScores, { classId: classId || null, classIds: !classId && useClassIds.length ? useClassIds : null, studentId: studentId || null, studentIds: parentLinkedIds || null, limit: 1000 }),
   readStudentRemarksMerged(db, user.school_id, hotRemarks, { classId: classId || null, classIds: !classId && useClassIds.length ? useClassIds : null, studentId: studentId || null, studentIds: parentLinkedIds || null, limit: 500 })
 ]);
 let assessments = rawAssessments;
 let scores = (user.role === 'student' || user.role === 'parent') ? filterPublishedScores(rawScores) : rawScores;
 if (user.role === 'teacher') {
   const assignedSubjs = await queryRows(db.from('school_subjects').select('id,class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher subject scope');
   const allowedClassSubj = new Set(assignedSubjs.map(s => `${s.class_id}:${s.id}`));
   assessments = assessments.filter(a => allowedClassSubj.has(`${a.class_id}:${a.subject_id}`));
   const allowedAssessmentIds = new Set(assessments.map(a => a.id));
   scores = scores.filter(s => allowedAssessmentIds.has(s.assessment_id));
 }
 const subjectIds = [...new Set(assessments.map(a => a.subject_id))];
 const assessmentIds = [...new Set([...assessments.map(a => a.id), ...scores.map(s => s.assessment_id),...remarks.map(r => r.assessment_id).filter(Boolean)])];
 const [subjects, allAssessmentRows, userIds] = await Promise.all([ subjectIds.length ? queryRows(db.from('school_subjects').select('id,name').eq('school_id',user.school_id).in('id', subjectIds).limit(1000), 'subject labels') : [], assessmentIds.length ? queryRows(db.from('assessments').select('id,name,assessment_type,assessment_date,total_marks,subject_id,class_id').eq('school_id', user.school_id).in('id', assessmentIds).limit(1000),'assessment labels') : [], [...new Set([...attendance.map(x=>x.marked_by), ...scores.map(x=>x.recorded_by),...remarks.map(x=>x.created_by)])] ]);
 const moreSubjectIds = [...new Set(allAssessmentRows.map(a => a.subject_id))].filter(id =>!subjects.some(s=>s.id===id));
 const moreSubjects = moreSubjectIds.length ? await queryRows(db.from('school_subjects').select('id,name').eq('school_id', user.school_id).in('id',moreSubjectIds).limit(1000), 'score subject labels') : [];
 const subjectById = new Map([...subjects, ...moreSubjects].map(s=>[s.id,s.name]));
 const assessmentById = new Map(allAssessmentRows.map(a=>[a.id,{...a,subject:subjectById.get(a.subject_id)||'Subject'}]));
 const actorById = new Map();
 if (userIds.length) { const actors = await queryRows(db.from('school_users').select('id,full_name,role').eq('school_id',user.school_id).in('id', userIds).limit(1000), 'record actor labels');
 actors.forEach(a=>actorById.set(a.id,a));
 } return { attendance: attendance.map(x=>({...x, studentName:students.find(s=>s.id===x.student_id)?.full_name||'Student',actor:actorById.get(x.marked_by)?.full_name||'School staff'})), assessments: assessments.map(a=>({...a, subject:subjectById.get(a.subject_id)||'Subject'})), scores: scores.map(s=>({...s, studentName:students.find(x=>x.id===s.student_id)?.full_name||'Student',assessment:assessmentById.get(s.assessment_id)||null, actor:actorById.get(s.recorded_by)?.full_name||'School staff'})), remarks: remarks.map(r=>({...r, studentName:students.find(x=>x.id===r.student_id)?.full_name||'Student', actor:actorById.get(r.created_by)?.full_name||'School staff'})), students };
 } async function createAttendanceNotifications(db, schoolId, classId, attendanceDate, records, actorUser = null) {
 try {
  if (!Array.isArray(records) || !records.length) {
    return { ok: true, attempted: 0, delivered: 0, failed: 0, skippedByPreference: 0, errors: [] };
  }
  const studentIds = [...new Set(records.map(r => r.student_id || r.studentId).filter(Boolean))];
  if (!studentIds.length) {
    return { ok: true, attempted: 0, delivered: 0, failed: 0, skippedByPreference: 0, errors: [] };
  }
  let linkErr = null;
  const [cls, students, linkRows] = await Promise.all([
    queryOne(db.from('school_classes').select('id,name,section').eq('id', classId).eq('school_id', schoolId).maybeSingle(), 'notif class lookup'),
    chunkedInQuery(studentIds, (batch) => queryRows(db.from('school_users').select('id,full_name').eq('school_id', schoolId).in('id', batch).limit(100), 'notif student names')),
    chunkedInQuery(studentIds, async (batch) => {
      const { data, error } = await db.from('parent_student_links').select('parent_id,student_id').eq('school_id', schoolId).in('student_id', batch).limit(500);
      if (error) {
        linkErr = error;
        console.error('[ArixSchool Notifications] Parent links lookup failed:', error.code || error.message);
        return [];
      }
      return data || [];
    })
  ]);
  const classLabel = cls ? `${cls.name}${cls.section ? ' ' + cls.section : ''}` : 'Class';
  const studentById = new Map(students.map(s => [s.id, s.full_name]));
  const parentsByStudent = new Map();
  for (const link of (linkRows || [])) {
    const list = parentsByStudent.get(link.student_id) || [];
    if (!list.includes(link.parent_id)) list.push(link.parent_id);
    parentsByStudent.set(link.student_id, list);
  }

  const notificationsToInsert = [];
  for (const r of records) {
    const stuId = r.student_id || r.studentId;
    const status = String(r.status || 'present').toLowerCase();
    const studentName = studentById.get(stuId) || 'Student';
    const statusWord = status === 'present' ? 'present' : status === 'absent' ? 'absent' : status === 'late' ? 'late' : 'excused';
    notificationsToInsert.push({ school_id: schoolId, user_id: stuId, student_id: stuId, title: `Attendance Marked: ${statusWord.toUpperCase()}`, body: `You were marked ${statusWord} today in school (${studentName} - ${classLabel}).`, attendance_date: attendanceDate, status: statusWord, is_read: false });
    const linkedParents = parentsByStudent.get(stuId) || [];
    for (const parentId of linkedParents) {
      notificationsToInsert.push({ school_id: schoolId, user_id: parentId, student_id: stuId, title: `Attendance Update: ${studentName} (${classLabel})`, body: `Your child ${studentName} (${classLabel}) is ${statusWord} today in school.`, attendance_date: attendanceDate, status: statusWord, is_read: false });
    }
  }

  const report = await insertBatchDetailed(db, notificationsToInsert);
  if (linkErr) {
    report.ok = false;
    report.errors.push('parent_links_lookup_failed');
  }
  if (!report.ok) {
    report.warning = `Attendance was saved, but ${report.failed || 'some'} alert notification(s) failed to deliver.`;
    if (actorUser) {
      await audit(db, actorUser, 'notification_delivery_failed', 'attendance', classId, {
        date: attendanceDate, failed: report.failed, attempted: report.attempted, errors: report.errors.slice(0, 5)
      }).catch(() => {});
    }
  }
  return report;
 } catch (err) {
  const msg = err && err.message ? err.message : 'notification_dispatch_failed';
  console.error('[ArixSchool Notifications] Failed to dispatch:', msg);
  if (actorUser) {
    await audit(db, actorUser, 'notification_delivery_failed', 'attendance', classId, {
      date: attendanceDate, error: msg
    }).catch(() => {});
  }
  return {
    ok: false,
    attempted: Array.isArray(records) ? records.length : 0,
    delivered: 0,
    failed: Array.isArray(records) ? records.length : 1,
    skippedByPreference: 0,
    errors: [msg],
    warning: 'Attendance was saved, but student/parent alert notifications failed to deliver.'
  };
 }
} async function handle(req, res) { assertPost(req);
 assertOrigin(req);
 assertSecrets();
 const body = await parseBody(req);
 const action = textField(body.action, 'Action', 1, 60);
 const db = getClient();
 await rateLimit(`backend:ip:${clientIp(req)}`, 3600, 60);
 const user = await getSessionUser(req, db);
 requireUser(user);
 await rateLimit(`backend:user:${user.id}`, 300, 60);
 if (action === 'parse_student_roster') { requireUser(user, ['principal', 'teacher']);
 await rateLimit(`roster:parse:user:${user.id}`, 12, 3600);
 const fileName = textField(body.fileName, 'Roster file name', 1, 180);
 const encoded = body.fileBase64;
 if (typeof encoded !== 'string' || encoded.length < 4 || encoded.length > 700000 || encoded.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) fail(400, 'Choose a valid CSV or Excel roster file.');
 const bytes = Buffer.from(encoded, 'base64');
 if (!bytes.length || bytes.toString('base64') !== encoded) fail(400, 'Choose a valid CSV or Excel roster file.');
 if (bytes.length > 512 * 1024) fail(413, 'Roster file must be 512 KB or smaller.');
 const ext = fileName.toLowerCase().split('.').pop();
 let rawRows;
 if (ext === 'csv') rawRows = csvRows(bytes.toString('utf8'));
 else if (ext === 'xlsx') rawRows = xlsxRows(bytes);
 else fail(400, 'Upload a .csv or .xlsx file.');
 if (rawRows.length < 2) fail(400, 'The roster needs a header row and at least one student.');
 if (rawRows.length > 251) fail(413, 'Import up to 250 students per roster file.');
 const headers = rawRows[0].map(v => String(v || '').trim());
 const idx = { name: rosterHeaderIndex(headers, ['student name','name','full_name','fullname']), className: rosterHeaderIndex(headers, ['class','class name','grade']), section: rosterHeaderIndex(headers, ['section','class section']), rollNo: rosterHeaderIndex(headers, ['roll no','roll number','rollno','roll']), dob: rosterHeaderIndex(headers, ['dob','date of birth','dateofbirth','birth date']), mobile: rosterHeaderIndex(headers, ['father mobile','father mobile number','fathermobile','parent mobile','mobile','mobile number']) };
 if (idx.name < 0 || idx.className < 0) fail(400, 'The roster must include Student Name and Class columns.Download the template for the expected headings.');
 const classes = await queryRows(db.from('school_classes').select('id,name,section').eq('school_id',user.school_id).limit(1000), 'roster class mapping');
 if (!classes.length) fail(400, 'Create your school classes before importing students.');
 const existingProfiles = await queryRows(db.from('student_profiles').select('class_id,roll_no').eq('school_id', user.school_id).limit(5000),'roster duplicate check');
 const rollSet = new Set(existingProfiles.filter(x => String(x.roll_no || '').trim()).map(x =>`${x.class_id}:${String(x.roll_no).trim().toLowerCase()}`));
 const errors = [], rows = [];
 for (let i = 1;
 i < rawRows.length;
 i++) { const cells = rawRows[i] || [];
 const val = n => n >= 0 ? String(cells[n] == null ? '' : cells[n]).trim() : '';
 const fullName = val(idx.name), classText = val(idx.className), sectionText = val(idx.section), rollNo = val(idx.rollNo), dobRaw = val(idx.dob), mobile = val(idx.mobile);
 const rowErrors = [];
 if (!fullName || fullName.length > 120) rowErrors.push('Student Name is required (maximum 120 characters).');
 if (!classText) rowErrors.push('Class is required.');
 if (rollNo.length > 40) rowErrors.push('Roll No must be 40 characters or fewer.');
 if (mobile.length > 32) rowErrors.push('Father Mobile must be 32 characters or fewer.');
 const nrm = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
 const classMatches = classes.filter(c => { const exact = nrm(c.name) === nrm(classText) && nrm(c.section) === nrm(sectionText);
 const combined = nrm(`${c.name}${c.section ? ' ' + c.section : ''}`) === nrm(classText) &&(!sectionText || nrm(c.section) === nrm(sectionText));
 return exact || combined;
 });
 if (!classMatches.length) rowErrors.push(`Class “${classText}${sectionText ? ` · ${sectionText}` : ''}” was not found. Check the class and section columns.`);
 if (classMatches.length > 1) rowErrors.push('Class and section are ambiguous. Fill in Section.');
 const parsedDate = parseExcelDate(dobRaw);
 if (parsedDate.error) rowErrors.push(parsedDate.error);
 if (parsedDate.value && parsedDate.value > new Date().toISOString().slice(0, 10)) rowErrors.push('DOB cannot be in the future.');
 const cls = classMatches[0];
 if (cls && user.role === 'teacher' && !(await teacherHasClassRole(db, user, cls.id))) { rowErrors.push('You can import students only into classes where you are appointed class teacher.');
 } if (cls && rollNo) { const key = `${cls.id}:${rollNo.toLowerCase()}`;
 if (rollSet.has(key)) rowErrors.push(`Roll No ${rollNo} is already used in ${cls.name}${cls.section ? ` · ${cls.section}` : ''}.`);
 else rollSet.add(key);
 } if (rowErrors.length) errors.push({ rowNumber: i + 1, message: rowErrors.join(' ') });
 else rows.push({ rowNumber: i + 1, fullName, classId: cls.id, className: cls.name, section:cls.section, rollNo, dateOfBirth: parsedDate.value, mobile, address: '', house: '' });
 } return json(res, 200, { ok: true, totalRows: rawRows.length - 1, rows, errors });
 } if (action === 'bulk_import_students') { requireUser(user, ['principal', 'teacher']);
 await rateLimit(`roster:import:user:${user.id}`, 12, 3600);
 if (!Array.isArray(body.rows) || body.rows.length < 1 || body.rows.length > 250) fail(400, 'Import between 1 and 250 students per roster.');
 const seenRolls = new Set();
 const prepared = [];
 const classRows = await queryRows(db.from('school_classes').select('id,name,section').eq('school_id',user.school_id).limit(1000), 'bulk roster class list');
 const classesById = new Map(classRows.map(c => [c.id, c]));
 for (let i = 0;
 i < body.rows.length;
 i++) { const row = body.rows[i] || {};
 const classId = ensureUuid(row.classId, 'Class');
 const cls = classesById.get(classId);
 if (!cls) fail(400, 'A class could not be found in this school. No students were imported.');
 if (user.role === 'teacher') await assertCanTeachClass(db, user, classId, null, true);
 const fullName = textField(row.fullName, 'Student name', 1, 120);
 const rollNo = optionalText(row.rollNo, 'Roll number', 40) || '';
 const mobile = optionalText(row.mobile, 'Mobile number', 32) || '';
 const address = optionalText(row.address, 'Address', 500) || '';
 const house = optionalText(row.house, 'House', 60) || '';
 const dateOfBirth = dateValue(row.dateOfBirth, 'Date of birth', true);
 if (dateOfBirth && dateOfBirth > new Date().toISOString().slice(0, 10)) fail(400, 'Date of birth cannot be in the future.');
 if (rollNo) { const key = `${classId}:${rollNo.toLowerCase()}`;
 if (seenRolls.has(key)) fail(409, `Roll number ${rollNo} appears more than once in this roster.`);
 seenRolls.add(key);
 } prepared.push({ rowNumber: Number(row.rowNumber) || i + 1, classId, className: cls.name, section:cls.section, fullName, rollNo, mobile, address, house, dateOfBirth });
 }
// Generate every credential before writing. The SQL RPC below commits the complete roster
// or none of it, so a conflict cannot leave an unnoticed partial import.
const credentials = new Array(prepared.length);
 const sqlRows = new Array(prepared.length);
 for (let i = 0;
 i < prepared.length;
 i += 4) { await Promise.all(prepared.slice(i, i + 4).map(async (row, offset) => { const index = i + offset;
 const loginId = randomId('ARX-STU-', 6);
 const password = randomPassword(18);
 const hashed = await hashPassword(password);
 sqlRows[index] = { class_id: row.classId, login_id: loginId, full_name: row.fullName, password_salt: hashed.password_salt, password_hash: hashed.password_hash, address: row.address, mobile: row.mobile, house: row.house, date_of_birth: row.dateOfBirth, roll_no: row.rollNo };
 credentials[index] = { rowNumber: row.rowNumber, fullName: row.fullName, className: `${row.className}${row.section ? ` · ${row.section}` : ''}`, section: row.section, rollNo: row.rollNo, loginId, password };
 }));
 } const { data: imported, error: importError } = await db.rpc('bulk_create_student_accounts', { p_school_id: user.school_id, p_created_by: user.id, p_students: sqlRows });
 if (importError) { if (importError.code === '23505') fail(409, 'The roster conflicts with an existing ID or roll number. No students were imported.');
 console.error('[ArixSchool DB] bulk roster import:', importError.code || importError.message);
 throw new Error('Roster import failed. No students were imported.');
 } if (!imported || imported.ok !== true || Number(imported.count) !== prepared.length) { if (imported?.error === 'duplicate_roll') fail(409, 'A roll number is already used in this class. No students were imported.');
 if (imported?.error === 'class_not_found') fail(400, 'A class could not be found. No students were imported.');
 if (imported?.error === 'invalid_batch') fail(400, 'The roster is invalid. No students were imported.');
 fail(409, 'The roster could not be imported safely. No students were imported.');
 } await audit(db, user, 'student_roster_import_batch', 'school', user.school_id, { count:credentials.length });
 return json(res, 201, { ok: true, credentials, imported: credentials.length });
 } if (action === 'rotate_student_credentials') { requireUser(user, ['principal','teacher']); await rateLimit(`rotate-creds:user:${user.id}`, 30, 3600);
 const classId = ensureUuid(body.classId, 'Class');
 await assertCanTeachClass(db, user, classId, null, user.role === 'teacher');
 if (!Array.isArray(body.studentIds) || body.studentIds.length < 1 || body.studentIds.length > 250) fail(400, 'Generate credentials for 1 to 250 students per class.');
 const ids = body.studentIds.map(id => ensureUuid(id, 'Student'));
 if (new Set(ids).size !== ids.length) fail(400, 'A student was selected more than once.');
 const profiles = await queryRows(db.from('student_profiles').select('user_id,roll_no').eq('school_id',user.school_id).eq('class_id', classId).in('user_id', ids).limit(250), 'credential class validation');
 if (profiles.length !== ids.length) fail(403, 'Every selected student must belong to this class.');
 const users = await queryRows(db.from('school_users').select('id,login_id,full_name,active').eq('school_id',user.school_id).eq('role', 'student').eq('active', true).in('id', ids).limit(250), 'credential student validation');
 if (users.length !== ids.length) fail(409, 'At least one selected student is inactive. Refresh the list and retry.');
 const profilesById = new Map(profiles.map(p => [p.user_id, p]));
 const credentials = [], hashedRows = [];

// Four concurrent scrypt operations use Node's standard worker pool efficiently without
// keeping a large number of memory-hard password derivations in flight at once.
for (let i = 0;
 i < users.length;
 i += 4) { const generated = await Promise.all(users.slice(i, i + 4).map(async student => { const password = randomPassword(18);
 const hashed = await hashPassword(password);
 return { student, password, hashed };
 }));
 for (const item of generated) { credentials.push({ id: item.student.id, fullName: item.student.full_name, loginId: item.student.login_id, password: item.password, rollNo: profilesById.get(item.student.id)?.roll_no || '' });
 hashedRows.push({ student_id: item.student.id, password_salt: item.hashed.password_salt,password_hash: item.hashed.password_hash });
 } }
// One database transaction rotates the entire class or none of it.
const { data: rotated, error } = await db.rpc('rotate_student_credentials_batch', { p_school_id:user.school_id, p_class_id: classId, p_credentials: hashedRows });
 if (error || !rotated || rotated.ok !== true || Number(rotated.count) !== ids.length) throw new Error('credential rotation failed');
 await Promise.all(ids.map(sid => invalidateUserSessions(sid)));
 await audit(db, user, 'student_credentials_rotated', 'class', classId, { count: credentials.length });
 return json(res, 200, { ok: true, credentials });
 } if (action === 'promote_class') { requireUser(user, ['principal']);
 const fromClassId = ensureUuid(body.fromClassId, 'Source class');
 const source = await classExists(db, user, fromClassId);
 const archive = body.archive === true;
 let target = null;
 if (!archive) { const targetClassId = ensureUuid(body.targetClassId, 'Destination class');
 if (targetClassId === fromClassId) fail(400, 'Choose a different destination class.');
 target = await classExists(db, user, targetClassId);
 } const profiles = await queryRows(db.from('student_profiles').select('user_id,roll_no').eq('school_id',user.school_id).eq('class_id', fromClassId).limit(2000), 'promotion student list');
 if (!profiles.length) fail(400, 'There are no students in the selected class.');
 const ids = profiles.map(p => p.user_id);
 const activeUsers = await queryRows(db.from('school_users').select('id').eq('school_id',user.school_id).eq('role', 'student').eq('active', true).in('id', ids).limit(2000), 'promotion active students');
 const activeIds = activeUsers.map(u => u.id);
 if (!activeIds.length) fail(400, 'The selected class has no active students to promote.');
 if (archive) { const { data: archived, error } = await db.rpc('archive_student_class', { p_school_id: user.school_id,p_class_id: fromClassId });
 if (error || !archived || archived.ok !== true || Number(archived.count) !== activeIds.length) throw new Error('student archive failed');
 await Promise.all(activeIds.map(sid => invalidateUserSessions(sid)));
 await audit(db, user, 'students_archived', 'class', fromClassId, { count: activeIds.length, className:`${source.name}${source.section ? ` · ${source.section}` : ''}` });
 return json(res, 200, { ok: true, archived: activeIds.length, className:`${source.name}${source.section ? ` · ${source.section}` : ''}` });
 } const moving = profiles.filter(p => activeIds.includes(p.user_id));
 const targetRolls = await queryRows(db.from('student_profiles').select('roll_no').eq('school_id',user.school_id).eq('class_id', target.id).limit(2000), 'promotion target roll numbers');
 const targetSet = new Set(targetRolls.map(p => String(p.roll_no ||'').trim().toLowerCase()).filter(Boolean));
 const conflicts = moving.filter(p => p.roll_no &&targetSet.has(String(p.roll_no).trim().toLowerCase())).map(p => p.roll_no);
 if (conflicts.length) fail(409, `Promotion stopped: roll numbers already exist in the destination class (${[...new Set(conflicts)].slice(0, 5).join(', ')}). Correct the duplicates first.`);
 const { data, error } = await db.from('student_profiles').update({ class_id: target.id }).eq('school_id',user.school_id).eq('class_id', fromClassId).in('user_id', activeIds).select('user_id');
 if (error) { if (error.code === '23505') fail(409, 'Promotion stopped because of a duplicate roll number in the destination class.');
 throw new Error('class promotion failed');
 } if (!data || data.length !== activeIds.length) throw new Error('class promotion incomplete');
 await audit(db, user, 'students_promoted', 'class', fromClassId, { count: activeIds.length, toClassId:target.id });
 const toLabel = `${target.name}${target.section ? ` · ${target.section}` : ''}`;
 await notifyStudentsAndParents(db, {
   schoolId: user.school_id, studentIds: activeIds, category: 'promotion',
   buildForStudent: () => ({ title: `Class Updated: ${toLabel}`, body: `You have been promoted to ${toLabel}.` }),
   buildForParent: ({ studentName }) => ({ title: `Class Promotion: ${studentName}`, body: `${studentName} has been promoted to ${toLabel}.` })
 });
 return json(res, 200, { ok: true, promoted: activeIds.length, from: `${source.name}${source.section ? ` · ${source.section}` : ''}`, to: toLabel });
 } if (action === 'generate_ai_remark') { requireUser(user, ['principal','teacher']);
 await rateLimit(`ai-remark:user:${user.id}`, 20, 3600);
 const studentId = ensureUuid(body.studentId, 'Student');
 const profile = await queryOne(db.from('student_profiles').select('class_id').eq('school_id',user.school_id).eq('user_id', studentId).maybeSingle(), 'AI remark student profile');
 if (!profile) fail(404, 'Student not found.');
 await assertClassRead(db, user, profile.class_id);
 const nameRow = await queryOne(db.from('school_users').select('full_name').eq('id',studentId).eq('school_id', user.school_id).eq('role', 'student').maybeSingle(), 'AI remark student name');
 if (!nameRow) fail(404, 'Student not found.');
 const [hotAiAtt, hotAiScores] = await Promise.all([ queryRows(db.from('attendance').select('status,attendance_date').eq('school_id',user.school_id).eq('student_id', studentId).order('attendance_date', { ascending: false }).limit(365), 'AI remark attendance'), queryRows(db.from('assessment_scores').select('assessment_id,obtained_marks,class_id').eq('school_id',user.school_id).eq('student_id', studentId).order('created_at', { ascending: false }).limit(50), 'AI remark scores') ]);
 const [attendance, scores] = await Promise.all([
   readAttendanceMerged(db, user.school_id, hotAiAtt, { studentId, classId: profile.class_id || null, limit: 365 }),
   readAssessmentScoresMerged(db, user.school_id, hotAiScores, { studentId, classId: profile.class_id || null, limit: 50 })
 ]);
 const assessments = scores.length ? await queryRows(db.from('assessments').select('id,name,assessment_type,total_marks,subject_id,assessment_date').eq('school_id', user.school_id).in('id', [...new Set(scores.map(s => s.assessment_id))]).limit(50), 'AI remark assessments') : [];
 const subjectIds = [...new Set(assessments.map(a => a.subject_id))];
 const subjects = subjectIds.length ? await queryRows(db.from('school_subjects').select('id,name').eq('school_id', user.school_id).in('id',subjectIds).limit(50), 'AI remark subjects') : [];
 const asById = new Map(assessments.map(a => [a.id, a]));
 const subjById = new Map(subjects.map(s =>[s.id, s.name]));
 const attendanceRate = attendance.length ? Math.round(attendance.filter(a =>['present','late'].includes(a.status)).length / attendance.length * 100) : null;
 const recentScores = scores.map(s => { const a = asById.get(s.assessment_id);
 if (!a || Number(a.total_marks) <= 0) return null;
 return { subject: subjById.get(a.subject_id) || 'Subject', assessment: a.name, type: a.assessment_type,obtained: Number(s.obtained_marks), total: Number(a.total_marks), percent:Math.round(Number(s.obtained_marks) / Number(a.total_marks) * 100), date: a.assessment_date };
 }).filter(Boolean).slice(0, 12);
 const groqKey = String(process.env.GROQ_KEY || '').trim();
 if (!groqKey) fail(503, 'AI remark unavailable. Please try again.', 'AI_REMARK_UNAVAILABLE');
 let note = '';
 try { const response = await fetch('https://api.groq.com/openai/v1/chat/completions', { method: 'POST', headers: { 'Authorization': `Bearer ${groqKey}`, 'Content-Type': 'application/json'}, signal: AbortSignal.timeout(12000), body: JSON.stringify({ model: 'openai/gpt-oss-20b', temperature: 0.35, max_completion_tokens: 160, reasoning_effort:'low', include_reasoning: false, messages: [ { role: 'system', content: 'Write exactly two short, constructive, empathetic sentences for a school report remark. Use only supplied attendance and marks. Do not invent results, diagnose, label, or overstate. Mention a strength and one practical area to improve where supported. If data is missing, say a little more evidence is needed. Return only the remark text.' }, { role: 'user', content: JSON.stringify({ studentFirstName:String(nameRow.full_name).trim().split(/ /)[0], attendanceRatePercent: attendanceRate,attendanceRecordsConsidered: attendance.length, recentAssessmentResults: recentScores }) } ] }) });
 if (!response.ok) throw new Error('AI provider unavailable');
 const result = await response.json();
 note = String(result?.choices?.[0]?.message?.content || '').trim().replace(/^['"“”]+|['"“”]+$/g, '');
 if (note.length < 20 || note.length > 600) throw new Error('AI response invalid');
 } catch { fail(502, 'AI remark unavailable. Please try again.', 'AI_REMARK_UNAVAILABLE');
 } await audit(db, user, 'ai_remark_generated', 'student', studentId, { attendanceRecords: attendance.length, scoreRecords: recentScores.length });
 return json(res, 200, { ok: true, note });
 } if (action === 'report_card_data') {
 requireUser(user, ['principal', 'teacher', 'student', 'parent']);
 await rateLimit(`report-cards:user:${user.id}`, 60, 3600);
 let requestedStudentId = body.studentId ? ensureUuid(body.studentId, 'Student') : null;
 if (user.role === 'student') {
   requestedStudentId = user.id;
 } else if (user.role === 'parent') {
   const linkedIds = await linkedParentStudentIds(db, user);
   if (!linkedIds.length) fail(403, 'No linked student accounts were found.');
   if (!requestedStudentId) requestedStudentId = linkedIds[0];
   if (!linkedIds.includes(requestedStudentId)) fail(403, 'You can only view report cards for your linked children.');
 }
 const assessmentFilterRaw = String(body.assessmentType || 'both').trim().toLowerCase();
 if (!['both', 'exam', 'test'].includes(assessmentFilterRaw)) fail(400, 'Assessment filter must be both, exam, or test.');
 const fromDate = dateValue(body.from, 'Start date', true);
 const toDate = dateValue(body.to, 'End date', true);
 if (fromDate && toDate && fromDate > toDate) fail(400, 'Start date cannot be after end date.');
 let classId = body.classId ? ensureUuid(body.classId, 'Class') : null;
 if (requestedStudentId && !classId) {
   const stuProfile = await queryOne(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', requestedStudentId).maybeSingle(), 'report-card student profile');
   if (!stuProfile || !stuProfile.class_id) fail(404, 'Student class record was not found.');
   classId = stuProfile.class_id;
 }
 if (!classId) fail(400, 'Choose a class or student to generate report cards.');
 const clsRow = await assertClassRead(db, user, classId);
 const allClassStudents = await listStudents(db, user, classId);
 if (!allClassStudents.length) fail(400, 'There are no students in the selected class.');
 const targetStudents = requestedStudentId ? allClassStudents.filter(s => s.id === requestedStudentId) : allClassStudents;
 if (!targetStudents.length) fail(404, 'The selected student was not found in this class.');
 const inClass = (table, select, orderColumn, maxRows = 20000) => () => {
   let q = db.from(table).select(select).eq('school_id', user.school_id).eq('class_id', classId);
   if (orderColumn) q = q.order(orderColumn, { ascending: false }).order('id', { ascending: true });
   return q;
 };
 const [schoolRow, classTeachersRows, hotAttendance, allAssessments, hotScores, hotRemarks] = await Promise.all([
   queryOne(db.from('schools').select('id,name,school_code').eq('id', user.school_id).maybeSingle(), 'report-card school'),
   queryRows(db.from('teacher_class_assignments').select('teacher_id').eq('school_id', user.school_id).eq('class_id', classId).limit(50), 'report-card class teachers'),
   queryAllPages(inClass('attendance', 'id,class_id,student_id,attendance_date,status,remarks,marked_by,created_at', 'attendance_date', 50000), 'attendance records', 50000),
   queryAllPages(inClass('assessments', 'id,class_id,subject_id,assessment_type,name,assessment_date,total_marks,created_by,created_at', 'assessment_date', 10000), 'assessment records', 10000),
   queryAllPages(inClass('assessment_scores', 'id,class_id,assessment_id,student_id,obtained_marks,score_remarks,recorded_by,created_at', 'created_at', 20000), 'score records', 20000),
   queryAllPages(inClass('student_remarks', 'id,class_id,student_id,category,note,assessment_id,created_by,created_at', 'created_at', 10000), 'remark records', 10000)
 ]);
 const [allAttendance, allScores, allRemarks] = await Promise.all([
   readAttendanceMerged(db, user.school_id, hotAttendance, { classId, fromDate: fromDate || null, toDate: toDate || null, limit: 50000 }),
   readAssessmentScoresMerged(db, user.school_id, hotScores, { classId, limit: 25000 }),
   readStudentRemarksMerged(db, user.school_id, hotRemarks, { classId, limit: 10000 })
 ]);
 const teacherIds = [...new Set(classTeachersRows.map(r => r.teacher_id).filter(Boolean))];
 const subjectIds = [...new Set(allAssessments.map(a => a.subject_id).filter(Boolean))];
 const [teacherUsers, subjects] = await Promise.all([
   teacherIds.length ? queryRows(db.from('school_users').select('id,full_name').eq('school_id', user.school_id).in('id', teacherIds).limit(50), 'report-card teacher names') : Promise.resolve([]),
   subjectIds.length ? queryRows(db.from('school_subjects').select('id,name').eq('school_id', user.school_id).in('id', subjectIds).limit(1000), 'report-card subject labels') : Promise.resolve([])
 ]);
 const subjectById = new Map(subjects.map(x => [x.id, x.name]));
 const inDateRange = d => {
   const s = String(d || '').slice(0, 10);
   if (fromDate && s && s < fromDate) return false;
   if (toDate && s && s > toDate) return false;
   return true;
 };
 const filteredAssessments = allAssessments.filter(a => {
   if (assessmentFilterRaw !== 'both' && String(a.assessment_type || '').toLowerCase() !== assessmentFilterRaw) return false;
   if (!inDateRange(a.assessment_date)) return false;
   return true;
 });
 const assessmentById = new Map(filteredAssessments.map(a => [a.id, { ...a, subject: subjectById.get(a.subject_id) || 'Subject' }]));
 const filteredScoresAll = allScores.filter(sc => assessmentById.has(sc.assessment_id));
 const filteredAttendanceAll = allAttendance.filter(a => inDateRange(a.attendance_date));
 const filteredRemarksAll = allRemarks.filter(r => {
   if (r.assessment_id && !assessmentById.has(r.assessment_id)) {
     if (assessmentFilterRaw !== 'both') return false;
   }
   if (assessmentFilterRaw === 'exam' && r.category === 'test') return false;
   if (assessmentFilterRaw === 'test' && r.category === 'exam') return false;
   return inDateRange(r.created_at);
 });
 // Compute class benchmarks across all students in the class for the selected filter
 const stuTotals = new Map();
 const subjStudentMap = new Map();
 for (const sc of filteredScoresAll) {
   const a = assessmentById.get(sc.assessment_id);
   if (!a || Number(a.total_marks) <= 0) continue;
   const obt = Number(sc.obtained_marks) || 0;
   const tot = Number(a.total_marks) || 0;
   const stAgg = stuTotals.get(sc.student_id) || { obtained: 0, total: 0 };
   stAgg.obtained += obt;
   stAgg.total += tot;
   stuTotals.set(sc.student_id, stAgg);
   const subjKey = a.subject || 'Subject';
   if (!subjStudentMap.has(subjKey)) subjStudentMap.set(subjKey, new Map());
   const sMap = subjStudentMap.get(subjKey);
   const subAgg = sMap.get(sc.student_id) || { obtained: 0, total: 0 };
   subAgg.obtained += obt;
   subAgg.total += tot;
   sMap.set(sc.student_id, subAgg);
 }
 const rankedStudents = [...stuTotals.entries()]
   .filter(([, v]) => v.total > 0)
   .map(([sid, v]) => ({ studentId: sid, pct: Math.round((v.obtained / v.total) * 1000) / 10 }))
   .sort((a, b) => b.pct - a.pct);
 const rankByStudent = {};
 let lastPct = null, currentRank = 0;
 rankedStudents.forEach((entry, idx) => {
   if (lastPct === null || entry.pct < lastPct) { currentRank = idx + 1; lastPct = entry.pct; }
   rankByStudent[entry.studentId] = {
     rank: currentRank,
     of: rankedStudents.length,
     percentile: rankedStudents.length > 1 ? Math.round(((rankedStudents.length - currentRank) / (rankedStudents.length - 1)) * 100) : 100
   };
 });
 const medianOf = nums => {
   if (!nums.length) return null;
   const sorted = nums.slice().sort((a, b) => a - b);
   const m = Math.floor(sorted.length / 2);
   const val = sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
   return Math.round(val * 10) / 10;
 };
 const classAverage = rankedStudents.length ? Math.round((rankedStudents.reduce((sum, x) => sum + x.pct, 0) / rankedStudents.length) * 10) / 10 : null;
 const classMedian = medianOf(rankedStudents.map(x => x.pct));
 const classHighest = rankedStudents.length ? rankedStudents[0].pct : null;
 const classLowest = rankedStudents.length ? rankedStudents[rankedStudents.length - 1].pct : null;
 const subjectStats = {};
 for (const [subjName, sMap] of subjStudentMap.entries()) {
   const pcts = [...sMap.values()].filter(v => v.total > 0).map(v => Math.round((v.obtained / v.total) * 1000) / 10);
   if (pcts.length) {
     subjectStats[subjName] = {
       avg: Math.round((pcts.reduce((a, b) => a + b, 0) / pcts.length) * 10) / 10,
       median: medianOf(pcts),
       highest: Math.max(...pcts),
       count: pcts.length
     };
   }
 }
 const targetIdSet = new Set(targetStudents.map(s => s.id));
 const nameById = new Map(targetStudents.map(x => [x.id, x.full_name]));
 const scopedAttendance = filteredAttendanceAll.filter(x => targetIdSet.has(x.student_id));
 const scopedScores = filteredScoresAll.filter(x => targetIdSet.has(x.student_id));
 const scopedRemarks = filteredRemarksAll.filter(x => targetIdSet.has(x.student_id));
 const scopedRanks = {};
 const serverSignatures = {};
 for (const st of targetStudents) {
   if (rankByStudent[st.id]) scopedRanks[st.id] = rankByStudent[st.id];
   const tot = stuTotals.get(st.id) || { obtained: 0, total: 0 };
   const attCnt = scopedAttendance.filter(a => a.student_id === st.id).length;
   serverSignatures[st.id] = transcriptSignature(`${schoolRow?.school_code || user.school_id}|${st.id}|${st.login_id}|${assessmentFilterRaw}|${fromDate || ''}|${toDate || ''}|${tot.obtained.toFixed(2)}|${tot.total.toFixed(2)}|${attCnt}`);
 }
 await audit(db, user, 'report_card_generated', requestedStudentId ? 'student' : 'class', requestedStudentId || classId, {
   assessmentType: assessmentFilterRaw,
   studentCount: targetStudents.length,
   from: fromDate || null,
   to: toDate || null
 });
 return json(res, 200, {
   ok: true,
   data: {
     school: schoolRow || { name: 'ArixSchool', school_code: '' },
     classInfo: { id: clsRow.id, name: clsRow.name, section: clsRow.section || '', teachers: teacherUsers },
     filters: { assessmentType: assessmentFilterRaw, from: fromDate || null, to: toDate || null, studentId: requestedStudentId },
     benchmarks: { classSize: Math.max(allClassStudents.length, rankedStudents.length), evaluatedCount: rankedStudents.length, classAverage, classMedian, classHighest, classLowest, subjectStats, rankByStudent: scopedRanks }, serverSignatures,
     students: targetStudents,
     attendance: scopedAttendance.map(x => ({ ...x, studentName: nameById.get(x.student_id) || 'Student' })),
     assessments: filteredAssessments.map(a => ({ ...a, subject: subjectById.get(a.subject_id) || 'Subject' })),
     scores: scopedScores.map(x => ({ ...x, studentName: nameById.get(x.student_id) || 'Student', assessment: assessmentById.get(x.assessment_id) || null })),
     remarks: scopedRemarks.map(x => ({ ...x, studentName: nameById.get(x.student_id) || 'Student', assessment: x.assessment_id ? assessmentById.get(x.assessment_id) || null : null }))
   }
 });
 } if (action === 'dashboard') return json(res, 200, { ok: true, data: await dashboard(db, user) });
 if (action === 'workspace_bootstrap') { const [classes, students, editPermissions] = await Promise.all([ listClasses(db, user), listStudents(db, user), user.role === 'teacher' ? queryRowsOptional(db.from('teacher_edit_permissions').select('class_id,can_edit') .eq('school_id', user.school_id).eq('teacher_id', user.id).limit(2000), 'teacher edit permissions') : Promise.resolve([]) ]);
 return json(res, 200, { ok: true, classes, students, editPermissions });
 } if (action === 'list_classes') return json(res, 200, {ok: true, classes: await listClasses(db, user) });
 if (action === 'list_teacher_edit_permissions') { requireUser(user, ['principal']);
 const permissions = await queryRows(db.from('teacher_edit_permissions') .select('id,class_id,teacher_id,can_edit,updated_at').eq('school_id', user.school_id).limit(5000), 'teacher edit permissions');
 return json(res, 200, { ok: true, permissions });
 } if (action === 'set_teacher_edit_permission') { requireUser(user, ['principal']);
 const classId = ensureUuid(body.classId, 'Class');
 const teacherId = ensureUuid(body.teacherId, 'Teacher');
 if (typeof body.canEdit !== 'boolean') fail(400, 'Choose whether edit access should be enabled.');
 await classExists(db, user, classId);
 const teacher = await queryOne(db.from('school_users').select('id,role,active') .eq('id', teacherId).eq('school_id', user.school_id).maybeSingle(), 'permission teacher');
 if (!teacher || teacher.role !== 'teacher' || !teacher.active) fail(400, 'Choose an active teacher from this school.');
 const [classAssignment, subjectAssignment] = await Promise.all([ queryOne(db.from('teacher_class_assignments').select('id').eq('school_id', user.school_id) .eq('class_id', classId).eq('teacher_id', teacherId).maybeSingle(), 'teacher class allocation'), queryOne(db.from('school_subjects').select('id').eq('school_id', user.school_id) .eq('class_id', classId).eq('teacher_id', teacherId).limit(1).maybeSingle(), 'teacher subject allocation') ]);
 if (!classAssignment && !subjectAssignment) fail(400, 'Allocate this teacher to the class or one of its subjects before granting edit access.');
 const { data, error } = await db.from('teacher_edit_permissions').upsert({ school_id: user.school_id, class_id: classId, teacher_id: teacherId, can_edit: body.canEdit, granted_by: user.id, updated_at: new Date().toISOString() }, { onConflict: 'school_id,class_id,teacher_id' }).select('class_id,teacher_id,can_edit').single();
 if (error) throw new Error('teacher edit permission update failed');
 await audit(db, user, body.canEdit ? 'teacher_edit_granted' : 'teacher_edit_revoked', 'class', classId, { teacherId });
 const permCls = await classExists(db, user, classId).catch(() => ({ name: 'your class', section: '' }));
 const permClsLabel = `${permCls.name}${permCls.section ? ' · ' + permCls.section : ''}`;
 await notifyUsers(db, {
   schoolId: user.school_id,
   userIds: [teacherId],
   excludeUserId: user.id,
   allowedRoles: ['teacher'],
   category: 'class_task',
   title: body.canEdit ? `Edit Access Granted: ${permClsLabel}` : `Edit Access Updated: ${permClsLabel}`,
   body: body.canEdit ? `${safeText(user.full_name, 80)} enabled record editing for you in ${permClsLabel}.` : `${safeText(user.full_name, 80)} switched your access for ${permClsLabel} to view-only.`
 });
 return json(res, 200, { ok: true, permission: data });
 } if (action === 'create_parent_account') { requireUser(user, ['principal']);
 await rateLimit(`parent-account:user:${user.id}`, 20, 3600);
 const fullName = textField(body.fullName, 'Parent name', 1, 120);
 const mobile = String(body.mobile || '').replace(/\D/g, '');
 if (mobile.length < 7 || mobile.length > 18) fail(400, 'Enter a valid parent mobile number.');
 const parentEmail = body.email == null || String(body.email).trim() === '' ? null : textField(body.email, 'Parent email', 5, 254).toLowerCase();
 if (parentEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parentEmail)) fail(400, 'Enter a valid parent email address.');
 if (!Array.isArray(body.studentIds) || body.studentIds.length < 1 || body.studentIds.length > 50) { fail(400, 'Choose between 1 and 50 children for this family account.');
 } const studentIds = [...new Set(body.studentIds.map(id => ensureUuid(id, 'Student')))];
 if (studentIds.length !== body.studentIds.length) fail(400, 'A child was selected more than once.');
 const found = await queryRows(db.from('school_users').select('id,active').eq('school_id', user.school_id) .eq('role', 'student').eq('active', true).in('id', studentIds).limit(50), 'parent link student validation');
 if (found.length !== studentIds.length) fail(400, 'Every selected child must be an active student in this school.');
 let parentUser = null;
 const contact = await queryOne(db.from('parent_contact_details').select('parent_id') .eq('school_id', user.school_id).eq('mobile', mobile).maybeSingle(), 'parent lookup by mobile');
 if (contact) { parentUser = await queryOne(db.from('school_users').select('id,login_id,full_name,email,role,active') .eq('school_id', user.school_id).eq('id', contact.parent_id).eq('role', 'parent').maybeSingle(), 'parent account lookup');
 if (!parentUser || !parentUser.active) fail(409, 'The mobile number is already linked to an inactive or invalid family account. Ask the principal to review it.');
 } if (parentEmail) { const emailOwners = await queryRows(db.from('school_users').select('id,school_id,role') .eq('email', parentEmail).eq('active', true).limit(3), 'parent email uniqueness check');
 if (emailOwners.some(owner => owner.id !== parentUser?.id)) { fail(409, 'This email is already registered to another school account. Use a different email so email-code sign-in remains unambiguous.');
 } } let credentials = null;
 if (!parentUser) { for (let i = 0;
 i < 4;
 i++) { const loginId = randomId('ARX-PAR-', 5);
 const password = randomPassword(18);
 const hash = await hashPassword(password);
 const { data, error } = await db.from('school_users').insert({ school_id: user.school_id, role: 'parent', login_id: loginId, full_name: fullName, email: parentEmail, password_salt: hash.password_salt, password_hash: hash.password_hash }).select('id,login_id,full_name,email,role,active').single();
 if (!error) { parentUser = data;
 credentials = { loginId, password };
 await audit(db, user, 'parent_created', 'school_user', data.id, { loginId });
 break;
 } if (error.code !== '23505') { console.error('[ArixSchool DB] parent insert', error.code || error.message);
 throw new Error('Family account creation failed');
 } } if (!parentUser) fail(503, 'Could not generate a unique family ID. Please try again.');
 } else { const patch = { full_name: fullName };
 if (parentEmail) patch.email = parentEmail;
 const { data, error } = await db.from('school_users').update(patch) .eq('school_id', user.school_id).eq('id', parentUser.id).eq('role', 'parent') .select('id,login_id,full_name,email,role,active').maybeSingle();
 if (error) throw new Error('Family account could not be updated');
 if (!data) fail(404, 'Family account was not found.');
 parentUser = data;
 } const { error: contactError } = await db.from('parent_contact_details').upsert({ school_id: user.school_id, parent_id: parentUser.id, mobile, updated_at: new Date().toISOString() }, { onConflict: 'school_id,parent_id' });
 if (contactError) { if (contactError.code === '23505') fail(409, 'This mobile number is already linked to another family account.');
 throw new Error('Parent mobile contact could not be saved. Apply the parent contact migration and retry.');
 } const existingLinks = await queryRows(db.from('parent_student_links').select('student_id') .eq('school_id', user.school_id).eq('parent_id', parentUser.id), 'existing parent links');
 const linkedSet = new Set(existingLinks.map(link => link.student_id));
 const toInsert = studentIds.filter(id => !linkedSet.has(id)).map(id => ({ school_id: user.school_id, parent_id: parentUser.id, student_id: id }));
 if (toInsert.length) { const { error } = await db.from('parent_student_links').insert(toInsert);
 if (error) throw new Error('Family account was created, but child linking failed. Retry linking the children.');
 } if (credentials) return json(res, 201, { ok: true, credentials, parent: { id: parentUser.id, loginId: parentUser.login_id, fullName: parentUser.full_name, email: parentUser.email, childCount: studentIds.length }, message: parentEmail ? 'Family account created. Email-code sign-in is enabled for the registered email.' : 'Family account created. Add a real email later to enable email-code sign-in.' });
 await audit(db, user, 'parent_children_linked', 'parent_account', parentUser.id, { children: toInsert.length, emailAdded: Boolean(parentEmail) });
 return json(res, 200, { ok: true, parent: { id: parentUser.id, loginId: parentUser.login_id, fullName: parentUser.full_name, email: parentUser.email, childCount: existingLinks.length + toInsert.length }, message: `Linked ${toInsert.length} new children to the existing family account.` });
 } if (action === 'bulk_import_attendance') { requireUser(user, ['principal', 'teacher']);
 const classId = ensureUuid(body.classId, 'Class');
 await assertCanTeachClass(db, user, classId, null, user.role === 'teacher');
 const attendanceDate = dateValue(body.date, 'Attendance date');
 if (!Array.isArray(body.rows) || !body.rows.length) fail(400, 'No attendance records provided.');
 const students = await listStudents(db, user, classId);
 const studentMap = new Map();
 students.forEach(s => { studentMap.set(String(s.id).toLowerCase(), s.id);
 studentMap.set(String(s.login_id).toLowerCase(), s.id);
 });
 const records = [];
 for (const r of body.rows) { const sId = studentMap.get(String(r.studentId || '').toLowerCase().trim());
 if (sId) { records.push({ school_id: user.school_id, class_id: classId, student_id: sId, attendance_date: attendanceDate, status: ['present', 'absent', 'late', 'excused'].includes(String(r.status).toLowerCase()) ?String(r.status).toLowerCase() : 'present', remarks: optionalText(r.remarks, 'Remarks', 500), marked_by: user.id });
 } } if (!records.length) fail(400, 'No matching students found in this class.');
 const canEditExisting = user.role === 'principal' || await teacherCanEditClass(db, user, classId);
 const result = canEditExisting ? await db.from('attendance').upsert(records, { onConflict: 'student_id,attendance_date' }) : await db.from('attendance').insert(records);
 if (result.error) { if (result.error.code === '23505') fail(409, 'Some attendance entries already exist for this date. Ask the principal to enable edit access before correcting them.');
 throw new Error('Attendance import failed');
 } await audit(db, user, 'attendance_imported', 'class', classId, { count: records.length, date: attendanceDate, updatedExisting: canEditExisting });
 await createAttendanceNotifications(db, user.school_id, classId, attendanceDate, records);
 return json(res, 200, { ok: true, message: `Imported ${records.length} attendance records. Students and linked parents have been notified.` });
 } if (action === 'bulk_import_scores') { requireUser(user, ['principal', 'teacher']);
 const assessmentId = ensureUuid(body.assessmentId, 'Assessment');
 const assessment = await queryOne(db.from('assessments').select('id,class_id,subject_id,name,assessment_date,total_marks').eq('id',assessmentId).eq('school_id', user.school_id).maybeSingle(), 'assessment validation');
 if (!assessment) fail(404, 'Assessment not found.');
 await assertCanTeachClass(db, user, assessment.class_id, assessment.subject_id, false, user.role === 'teacher');
 const students = await listStudents(db, user, assessment.class_id);
 const studentMap = new Map();
 students.forEach(s => { studentMap.set(String(s.id).toLowerCase(), s.id);
 studentMap.set(String(s.login_id).toLowerCase(), s.id);
 });
 const scoreRows = [];
 for (const r of (body.rows || [])) { const sId = studentMap.get(String(r.studentId || '').toLowerCase().trim());
 if (sId) { scoreRows.push({ school_id: user.school_id, class_id: assessment.class_id, assessment_id: assessmentId, student_id: sId, obtained_marks: numeric(r.obtainedMarks, 'Obtained marks', 0, assessment.total_marks), score_remarks: optionalText(r.remarks, 'Remark', 500), recorded_by: user.id });
 } } if (!scoreRows.length) fail(400, 'No matching students found for marks import.');
 const existingScores = await queryRows(db.from('assessment_scores').select('student_id') .eq('school_id', user.school_id).eq('assessment_id', assessmentId) .in('student_id', scoreRows.map(row => row.student_id)).limit(250), 'existing imported scores');
 const existingIds = new Set(existingScores.map(row => row.student_id));
 const hasExisting = scoreRows.some(row => existingIds.has(row.student_id));
 const hasNew = scoreRows.some(row => !existingIds.has(row.student_id));
 const canEditExisting = user.role === 'principal' || await teacherCanEditClass(db, user, assessment.class_id);
 const isSubjectTeacher = user.role === 'principal' || await teacherHasSubjectRole(db, user, assessment.class_id, assessment.subject_id);
 if (user.role === 'teacher' && hasExisting && !canEditExisting) fail(403, 'Edit access is required to correct marks that have already been submitted.');
 if (user.role === 'teacher' && hasNew && !isSubjectTeacher) fail(403, 'Only the appointed subject teacher can enter new marks.');
 const useUpsert = user.role === 'principal' || (user.role === 'teacher' && canEditExisting);
 const result = useUpsert ? await db.from('assessment_scores').upsert(scoreRows, { onConflict: 'assessment_id,student_id' }) : await db.from('assessment_scores').insert(scoreRows);
 if (result.error) { if (result.error.code === '23505') fail(409, 'Marks already exist for at least one student. Enable edit access before correcting them.');
 throw new Error('Marks import failed');
 } await audit(db, user, 'scores_imported', 'assessment', assessmentId, { count: scoreRows.length, updatedExisting: hasExisting });
 {
   const scoreByStu = new Map(scoreRows.map(r => [r.student_id, r]));
   const aName = safeText(assessment.name || 'Assessment', 80);
   const aTotal = Number(assessment.total_marks);
   await notifyStudentsAndParents(db, {
     schoolId: user.school_id, studentIds: scoreRows.map(r => r.student_id), category: 'marks', eventDate: assessment.assessment_date,
     buildForStudent: ({ studentId }) => {
       const r = scoreByStu.get(studentId);
       const pct = aTotal > 0 ? Math.round((Number(r.obtained_marks) / aTotal) * 100) : 0;
       return { title: `Marks Recorded: ${aName}`, body: `You scored ${r.obtained_marks} / ${aTotal} (${pct}%) in ${aName}.` };
     },
     buildForParent: ({ studentId, studentName, classLabel }) => {
       const r = scoreByStu.get(studentId);
       const pct = aTotal > 0 ? Math.round((Number(r.obtained_marks) / aTotal) * 100) : 0;
       return { title: `Marks Update: ${studentName}`, body: `${studentName} (${classLabel}) scored ${r.obtained_marks} / ${aTotal} (${pct}%) in ${aName}.` };
     }
   });
 }
 return json(res, 200, { ok: true, message: `Imported ${scoreRows.length} marks records. Students and parents have been notified.` });
 } if (action === 'principal_delete_student') { requireUser(user, ['principal']); await rateLimit(`delete-student:user:${user.id}`, 30, 3600);
 const studentId = ensureUuid(body.studentId, 'Student');
 const target = await queryOne(db.from('school_users').select('id,role,full_name,login_id').eq('id', studentId).eq('school_id', user.school_id).eq('role', 'student').maybeSingle(), 'delete student check');
 if (!target) fail(404, 'Student not found in this school.');
 if (body.confirmName !== undefined && String(body.confirmName).trim() !== String(target.full_name).trim()) {
   fail(400, 'The typed student name does not match.');
 }
 await Promise.all([
   db.from('login_sessions').delete().eq('user_id', studentId),
   db.from('parent_student_links').delete().eq('student_id', studentId).eq('school_id', user.school_id),
   db.from('user_notifications').delete().eq('student_id', studentId).eq('school_id', user.school_id)
 ]);
 await db.from('student_profiles').delete().eq('user_id', studentId).eq('school_id', user.school_id);
 await db.from('school_users').delete().eq('id', studentId).eq('school_id', user.school_id).eq('role', 'student');
 await invalidateUserSessions(studentId);
 await audit(db, user, 'student_deleted', 'student', studentId, { loginId: target.login_id });
 return json(res, 200, { ok: true, message: 'Student deleted.' });
 } if (action === 'principal_delete_school') { requireUser(user, ['principal']); await rateLimit(`delete-school:user:${user.id}`, 3, 3600, { tier: 'auth-login' });
 const code = textField(body.confirmSchoolCode, 'School ID', 2, 50);
 const school = await queryOne(db.from('schools').select('id, school_code').eq('id',user.school_id).single(), 'school check');
 if (!school || school.school_code !== code) fail(400, 'The school ID does not match.');
 await audit(db, user, 'school_deleted', 'school', user.school_id, { schoolCode: school.school_code });
 await db.from('schools').delete().eq('id', user.school_id);
 await invalidateSchoolCache(user.school_id);
 await destroySession(req, res, db);
 return json(res, 200, { ok: true, message: 'School deleted.' });
 } if (action === 'list_teachers') { requireUser(user, ['principal']);
 const teachers = await queryRows(db.from('school_users').select('id,login_id,full_name,active,created_at').eq('school_id',user.school_id).eq('role', 'teacher').order('full_name').limit(1000), 'teacher list');
 const [assignments, subjects] = await Promise.all([ queryRows(db.from('teacher_class_assignments').select('teacher_id,class_id').eq('school_id',user.school_id).limit(2000), 'teacher assignment list'), queryRows(db.from('school_subjects').select('teacher_id,class_id,name').eq('school_id',user.school_id). not('teacher_id','is',null).limit(2000), 'subject assignment list') ]);
 const classes = await queryRows(db.from('school_classes').select('id,name,section').eq('school_id',user.school_id).limit(1000), 'class labels');
 return json(res, 200, { ok: true, teachers: teachers.map(t=>({...t, classes:[...new Set([...assignments.filter(a=>a.teacher_id===t.id).map(a=>classes.find(c=>c.id===a.class_id)).filter(Boolean).map(c=>`${c.name}${c.section?` · ${c.section}`:''}`),...subjects.filter(s=>s.teacher_id===t.id).map(s=>classes.find(c=>c.id===s.class_id)).filter(Boolean).map(c=>`${c.name}${c.section?` · ${c.section}`:''}`)])]})) });
 } if (action === 'create_teacher') { requireUser(user, ['principal']);
 const fullName = textField(body.fullName, 'Teacher name', 1, 120);
 const result = await insertTeacher(db, user, fullName);
 return json(res, 201, { ok: true, ...result, message: 'Teacher account created. Save these credentials now; the password is shown only once.' });
 } if (action === 'principal_update_class') { requireUser(user, ['principal']);
 const classId = ensureUuid(body.classId, 'Class');
 const patch = {};
 if (body.name !== undefined) patch.name = textField(body.name, 'Class name', 1, 60);
 if (body.section !== undefined) patch.section = optionalText(body.section, 'Section', 30) || '';
 if (!Object.keys(patch).length) fail(400, 'Provide a class name or section to update.');
 const { data, error } = await db.from('school_classes').update(patch).eq('id', classId).eq('school_id',user.school_id).select('id,name,section').maybeSingle();
 if (error) { if (error.code === '23505') fail(409, 'That class and section already exist.');
 throw new Error('class update failed');
 } if (!data) fail(404, 'Class not found.');
 await audit(db, user, 'class_updated', 'class', classId, {});
 return json(res, 200, { ok: true, class: data });
 } if (action === 'create_class') { requireUser(user, ['principal']);
 const name = textField(body.name, 'Class name', 1, 60);
 const section = optionalText(body.section, 'Section', 30) || '';
 const { data, error } = await db.from('school_classes').insert({ school_id: user.school_id, name, section}).select('id,name,section,created_at').single();
 if (error) { if (error.code === '23505') fail(409, 'That class and section already exist.');
 throw new Error('class creation failed');
 } await audit(db,user,'class_created','class',data.id,{name,section});
 return json(res,201,{ok:true,class:data});
 } if (action === 'assign_class_teacher') { requireUser(user, ['principal']);
 const classId=ensureUuid(body.classId,'Class'), teacherId=ensureUuid(body.teacherId,'Teacher');
 await classExists(db,user,classId);
 const teacher=await queryOne(db.from('school_users').select('id,role,active').eq('id',teacherId).eq('school_id',user.school_id).maybeSingle(),'teacher validation');
 if(!teacher || teacher.role!=='teacher' || !teacher.active) fail(400,'Choose an active teacher from this school.');
 const {data,error}=await db.from('teacher_class_assignments').insert({school_id:user.school_id,class_id: classId,teacher_id:teacherId,assigned_by:user.id}).select('id,class_id,teacher_id').single();
 if(error){if(error.code==='23505')fail(409,'This teacher is already allocated to that class.');
throw new Error('class teacher assignment failed');
} await audit(db,user,'class_teacher_assigned','class',classId,{teacherId});
 const assignedCls = await classExists(db, user, classId).catch(() => ({ name: 'a class', section: '' }));
 const assignedClsLabel = `${assignedCls.name}${assignedCls.section ? ' · ' + assignedCls.section : ''}`;
 await notifyUsers(db, {
   schoolId: user.school_id,
   userIds: [teacherId],
   excludeUserId: user.id,
   allowedRoles: ['teacher'],
   category: 'class_task',
   title: `Class Allocation: ${assignedClsLabel}`,
   body: `You have been appointed as Class Teacher for ${assignedClsLabel} by ${safeText(user.full_name, 80)}.`
 });
 return json(res,201,{ok:true,assignment:data});
 } if (action === 'create_subject') { requireUser(user, ['principal']);
 const classId=ensureUuid(body.classId,'Class');
 await classExists(db,user,classId);
 const name=textField(body.name,'Subject name',1,100);
 let teacherId=null;
 if(body.teacherId){teacherId=ensureUuid(body.teacherId,'Teacher');
const t=await queryOne(db.from('school_users').select('id,role,active').eq('id',teacherId).eq('school_id',user.school_id).maybeSingle(),'subject teacher validation');
if(!t||t.role!=='teacher'||!t.active)fail(400,'Choose an active teacher from this school.');
} const displayOrder=body.displayOrder===undefined?0:Math.round(numeric(body.displayOrder,'Display order',0,10000));
 const {data,error}=await db.from('school_subjects').insert({school_id:user.school_id,class_id:classId,name,teacher_id:teacherId,display_order:displayOrder}).select('id,class_id,name,teacher_id,display_order').single();
 if(error){if(error.code==='23505')fail(409,'That subject already exists in this class.');
throw new Error('subject creation failed');
} await audit(db,user,'subject_created','subject',data.id,{classId,teacherId});
 if (teacherId) {
   const subCls = await classExists(db, user, classId).catch(() => ({ name: 'Class', section: '' }));
   const subClsLabel = `${subCls.name}${subCls.section ? ' · ' + subCls.section : ''}`;
   await notifyUsers(db, {
     schoolId: user.school_id,
     userIds: [teacherId],
     excludeUserId: user.id,
     allowedRoles: ['teacher'],
     category: 'class_task',
     title: `Subject Assigned: ${name}`,
     body: `You have been assigned to teach ${name} for ${subClsLabel}.`
   });
 }
 return json(res,201,{ok:true,subject:data});
 } if (action === 'principal_update_subject') { requireUser(user, ['principal']);
 const subjectId = ensureUuid(body.subjectId, 'Subject');
 const patch = {};
 if (body.name !== undefined) patch.name = textField(body.name, 'Subject name', 1, 100);
 if (Object.prototype.hasOwnProperty.call(body, 'teacherId')) { if (body.teacherId) { const teacherId = ensureUuid(body.teacherId, 'Teacher');
 const teacher = await queryOne(db.from('school_users').select('id,role,active').eq('id',teacherId).eq('school_id', user.school_id).maybeSingle(), 'subject teacher validation');
 if (!teacher || teacher.role !== 'teacher' || !teacher.active) fail(400, 'Choose an active teacher from this school.');
 patch.teacher_id = teacherId;
 } else patch.teacher_id = null;
 } if (!Object.keys(patch).length) fail(400, 'Provide a subject name or teacher allocation to update.');
 const { data, error } = await db.from('school_subjects').update(patch).eq('id',subjectId).eq('school_id', user.school_id).select('id,class_id,name,teacher_id,display_order').maybeSingle();
 if (error) { if (error.code === '23505') fail(409, 'That subject name already exists in this class.');
 throw new Error('subject update failed');
 } if (!data) fail(404, 'Subject not found.');
 await audit(db, user, 'subject_updated', 'subject', subjectId, {});
 return json(res, 200, { ok: true, subject: data });
 } if (action === 'assign_subject_teacher') { requireUser(user, ['principal']);
 const subjectId=ensureUuid(body.subjectId,'Subject');
 let teacherId=null;
 if(body.teacherId){teacherId=ensureUuid(body.teacherId,'Teacher');
const t=await queryOne(db.from('school_users').select('id,role,active').eq('id',teacherId).eq('school_id',user.school_id).maybeSingle(),'subject teacher validation');
if(!t||t.role!=='teacher'||!t.active)fail(400,'Choose an active teacher from this school.');
} const {data,error}=await db.from('school_subjects').update({teacher_id:teacherId}).eq('id',subjectId).eq ('school_id',user.school_id).select('id,class_id,name,teacher_id').maybeSingle();
 if(error)throw new Error('subject assignment failed');
 if(!data)fail(404,'Subject not found.');
 await audit(db,user,'subject_teacher_assigned','subject',subjectId,{teacherId});
 if (teacherId && data.class_id) {
   const subCls = await classExists(db, user, data.class_id).catch(() => ({ name: 'Class', section: '' }));
   const subClsLabel = `${subCls.name}${subCls.section ? ' · ' + subCls.section : ''}`;
   await notifyUsers(db, {
     schoolId: user.school_id,
     userIds: [teacherId],
     excludeUserId: user.id,
     allowedRoles: ['teacher'],
     category: 'class_task',
     title: `Subject Assigned: ${data.name}`,
     body: `You have been assigned to teach ${data.name} for ${subClsLabel}.`
   });
 }
 return json(res,200,{ok:true,subject:data});
 } if (action === 'create_student') { requireUser(user, ['principal','teacher']);
 const result=await createStudent(db,user,body);
 return json(res,201,{ok:true,...result,message:'Student account created. Save these credentials now; the password is shown only once.'});
 } if (action === 'list_students') { const classId=body.classId?ensureUuid(body.classId,'Class'):null;
 const studentId=body.studentId?ensureUuid(body.studentId,'Student'):null;
 const students=await listStudents(db,user,classId,studentId);
 return json(res,200,{ok:true,students});
 } if (action === 'mark_attendance') { requireUser(user,['principal','teacher']);
 const classId=ensureUuid(body.classId,'Class');
 await assertCanTeachClass(db,user,classId,null,user.role==='teacher');
 const attendanceDate=dateValue(body.date,'Attendance date');
 if(!Array.isArray(body.records)||body.records.length<1||body.records.length>250)fail(400,'Select between 1 and 250 students to record attendance.');
 const allowed=new Set(['present','absent','late','excused']);
 const seen=new Set();
 const records=body.records.map(r=>{ const studentId=ensureUuid(r.studentId,'Student');
 if(seen.has(studentId))fail(400,'A student appears more than once in this attendance form.');
 seen.add(studentId);
 const status=String(r.status||'');
 if(!allowed.has(status))fail(400,'Choose a valid attendance status.');
 return {school_id:user.school_id,class_id:classId,student_id:studentId,attendance_date:attendanceDate,status,remarks:optionalText(r.remarks,'Attendance remark',500),marked_by:user.id};
 });
 const validProfiles=await queryRows(db.from('student_profiles').select('user_id').eq('school_id',user.school_id).eq('class_id',classId).in('user_id',[...seen]).limit(300),'attendance students validation');
 if(validProfiles.length!==seen.size)fail(400,'Every selected student must belong to this class.');
 const canEditExisting = user.role === 'principal' || await teacherCanEditClass(db, user, classId);
 const result = canEditExisting ? await db.from('attendance').upsert(records,{onConflict:'student_id,attendance_date'}).select('id,student_id,status,attendance_date') : await db.from('attendance').insert(records).select('id,student_id,status,attendance_date');
 if(result.error){if(result.error.code==='23505')fail(409,'Attendance already exists for at least one student on that date. Ask the principal to enable edit access before correcting it.');
throw new Error('attendance save failed');
} await audit(db, user, 'attendance_recorded', 'attendance', null, { classId, date: attendanceDate, count:records.length, updatedExisting:canEditExisting });
 const notifReport = await createAttendanceNotifications(db, user.school_id, classId, attendanceDate, result.data || records, user);
 return json(res,201,{ok:true,saved:result.data?.length||records.length,notifications:notifReport,warning:notifReport.warning||undefined,message:notifReport.warning||(user.role==='teacher'?(canEditExisting?'Attendance saved; existing entries can now be corrected.':'Attendance saved. Existing entries require principal-enabled edit access.'):'Attendance saved.')});
 } if (action === 'create_assessment') { requireUser(user,['principal','teacher']);
 const classId=ensureUuid(body.classId,'Class'), subjectId=ensureUuid(body.subjectId,'Subject');
 await assertCanTeachClass(db,user,classId,subjectId,false,true);
 const subject=await queryOne(db.from('school_subjects').select('id').eq('id',subjectId).eq('class_id',classId).eq('school_id',user.school_id).maybeSingle(),'assessment subject validation');
 if(!subject)fail(400,'Choose a subject belonging to this class.');
 const assessmentType=String(body.assessmentType||'');
 if(!['test','exam'].includes(assessmentType))fail(400,'Choose test or exam.');
 const name=textField(body.name,'Assessment name',1,120), assessmentDate=dateValue(body.date,'Assessment date'), totalMarks=numeric(body.totalMarks,'Total marks',0.01,1000000);
 const {data,error}=await db.from('assessments').insert({school_id:user.school_id,class_id:classId,subject_id:subjectId,assessment_type:assessmentType,name,assessment_date:assessmentDate,total_marks:totalMarks,created_by:user.id}).select('id,class_id,subject_id,assessment_type,name,assessment_date,total_marks').single();
 if(error)throw new Error('assessment creation failed');
 await audit(db,user,'assessment_created','assessment',data.id,{classId,subjectId,assessmentType});
 {
   const subjRow = await queryOne(db.from('school_subjects').select('name').eq('id', subjectId).eq('school_id', user.school_id).maybeSingle(), 'notif assess subject').catch(() => null);
   const subjName = safeText(subjRow?.name || 'Subject', 60);
   const typeLabel = assessmentType === 'exam' ? 'Exam' : 'Test';
   await notifyClass(db, {
     schoolId: user.school_id, classId, category: 'exam', eventDate: assessmentDate,
     buildForStudent: ({ classLabel }) => ({ title: `New ${typeLabel}: ${name}`, body: `${subjName} (${classLabel}) · ${totalMarks} marks · Date: ${assessmentDate}.` }),
     buildForParent: ({ studentName, classLabel }) => ({ title: `${typeLabel} Scheduled: ${studentName}`, body: `${name} (${subjName}, ${totalMarks} marks) for ${studentName} (${classLabel}) on ${assessmentDate}.` })
   });
 }
 return json(res,201,{ok:true,assessment:data});
 } if (action === 'save_scores') { requireUser(user,['principal','teacher']);
 const assessmentId=ensureUuid(body.assessmentId,'Assessment');
 const assessment=await queryOne(db.from('assessments').select('id,class_id,subject_id,name,assessment_date,total_marks').eq('id',assessmentId).eq('school_id',user.school_id).maybeSingle(),'assessment validation');
 if(!assessment)fail(404,'Assessment not found.');
 const isSubjectTeacher = user.role === 'teacher' ? await teacherHasSubjectRole(db, user, assessment.class_id, assessment.subject_id) : true;
 const canEditExisting = user.role === 'principal' || (user.role === 'teacher' && isSubjectTeacher && await teacherCanEditClass(db, user, assessment.class_id));
 if (user.role === 'teacher' && !isSubjectTeacher) fail(403, 'You are not the appointed teacher for this assessment subject.');
 if(!Array.isArray(body.records)||body.records.length<1||body.records.length>250)fail(400,'Enter marks for between 1 and 250 students.');
 const seen=new Set();
 const scoreRows=body.records.map(r=>{ const studentId=ensureUuid(r.studentId,'Student');
 if(seen.has(studentId))fail(400,'A student appears more than once.');
seen.add(studentId);
 const marks=numeric(r.obtainedMarks,'Obtained marks',0,assessment.total_marks);
 return {school_id:user.school_id,class_id:assessment.class_id,assessment_id:assessmentId,student_id:studentId,obtained_marks:marks,score_remarks:optionalText(r.remarks,'Score remark',500),recorded_by:user.id};
 });
 const profiles=await queryRows(db.from('student_profiles').select('user_id').eq('school_id',user.school_id).eq('class_id',assessment.class_id).in('user_id',[...seen]).limit(300),'score students validation');
 if(profiles.length!==seen.size)fail(400,'Every student must belong to the assessment class.');
 const existingScores = await queryRows(db.from('assessment_scores').select('student_id') .eq('school_id', user.school_id).eq('assessment_id', assessmentId).in('student_id', [...seen]).limit(250), 'existing score validation');
 const existingIds = new Set(existingScores.map(row => row.student_id));
 const hasExisting = scoreRows.some(row => existingIds.has(row.student_id));
 const hasNew = scoreRows.some(row => !existingIds.has(row.student_id));
 if (user.role === 'teacher' && hasExisting && !canEditExisting) { fail(403, 'Edit access is required to correct marks that have already been submitted.');
 } if (user.role === 'teacher' && hasNew && !isSubjectTeacher) { fail(403, 'Only the appointed subject teacher can enter new marks.');
 } const useUpsert = user.role === 'principal' || (user.role === 'teacher' && canEditExisting);
 const result = useUpsert ? await db.from('assessment_scores').upsert(scoreRows,{onConflict:'assessment_id,student_id'}).select('id,student_id,obtained_marks') : await db.from('assessment_scores').insert(scoreRows).select('id,student_id,obtained_marks');
 if(result.error){if(result.error.code==='23505')fail(409,'Marks already exist for at least one student. Refresh and retry.');
if(result.error.message?.includes('Obtained marks exceed'))fail(400,'Obtained marks cannot exceed total marks.');
throw new Error('score save failed');
} await audit(db,user,'scores_recorded','assessment',assessmentId,{count:scoreRows.length,classId:assessment.class_id,updatedExisting:hasExisting});
 {
   const scoreByStu = new Map(scoreRows.map(r => [r.student_id, r]));
   const aName = safeText(assessment.name || 'Assessment', 80);
   const aTotal = Number(assessment.total_marks);
   await notifyStudentsAndParents(db, {
     schoolId: user.school_id, studentIds: scoreRows.map(r => r.student_id), category: 'marks', eventDate: assessment.assessment_date,
     buildForStudent: ({ studentId }) => {
       const r = scoreByStu.get(studentId);
       const pct = aTotal > 0 ? Math.round((Number(r.obtained_marks) / aTotal) * 100) : 0;
       return { title: `Marks ${hasExisting ? 'Updated' : 'Published'}: ${aName}`, body: `You scored ${r.obtained_marks} / ${aTotal} (${pct}%) in ${aName}.` };
     },
     buildForParent: ({ studentId, studentName, classLabel }) => {
       const r = scoreByStu.get(studentId);
       const pct = aTotal > 0 ? Math.round((Number(r.obtained_marks) / aTotal) * 100) : 0;
       return { title: `Marks Update: ${studentName}`, body: `${studentName} (${classLabel}) scored ${r.obtained_marks} / ${aTotal} (${pct}%) in ${aName}.` };
     }
   });
 }
 return json(res,201,{ok:true,saved:result.data?.length||scoreRows.length,message:user.role==='teacher'?(hasExisting?'Marks updated.':'Marks saved.'):'Marks saved.'});
 } if (action === 'add_remark') { requireUser(user,['principal','teacher']);
 const studentId=ensureUuid(body.studentId,'Student');
 const profile=await queryOne(db.from('student_profiles').select('class_id').eq('school_id',user.school_id ).eq('user_id',studentId).maybeSingle(),'remark student');
 if(!profile)fail(404,'Student not found.');
 await assertClassRead(db,user,profile.class_id);
 const category=String(body.category||'');
 if(!['overall','strength','weakness','test','exam'].includes(category))fail(400,'Choose a valid remark type.');
 const note=textField(body.note,'Remark',1,2000);
 let assessmentId=null;
 if(body.assessmentId){assessmentId=ensureUuid(body.assessmentId,'Assessment');
const a=await queryOne(db.from('assessments').select('id,assessment_type').eq('id',assessmentId).eq('school_id',user.school_id).eq('class_id',profile.class_id).maybeSingle(),'remark assessment validation');
if(!a)fail(400,'The assessment must belong to the student’s class.');
if((category==='test'||category==='exam')&&a.assessment_type!==category)fail(400,'Choose an assessment that matches the remark type.');
} const {data,error}=await db.from('student_remarks').insert({school_id:user.school_id,class_id:profile.class_id,student_id:studentId,category,note,assessment_id:assessmentId,created_by:user.id}).select('id,category, note,assessment_id,created_at').single();
 if(error)throw new Error('remark creation failed');
 await audit(db,user,'remark_added','student_remark',data.id,{category,studentId});
 {
   const preview = safeText(note, 180);
   const catLabel = category === 'weakness' ? 'Area to Improve' : category.charAt(0).toUpperCase() + category.slice(1);
   await notifyStudentsAndParents(db, {
     schoolId: user.school_id, studentIds: [studentId], category: 'remark',
     buildForStudent: () => ({ title: `New Teacher Note (${catLabel})`, body: preview }),
     buildForParent: ({ studentName }) => ({ title: `Teacher Note for ${studentName} (${catLabel})`, body: preview })
   });
 }
 return json(res,201,{ok:true,remark:data});
 } if (action === 'records') return json(res,200,{ok:true,data:await records(db,user,body)});
 if (action === 'teacher_update_student') { requireUser(user, ['teacher']);
 const studentId = ensureUuid(body.studentId, 'Student');
 const profile = await queryOne(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', studentId).maybeSingle(), 'teacher edit student profile');
 if (!profile) fail(404, 'Student not found.');
 await assertCanEditClass(db, user, profile.class_id);
 const fullName = textField(body.fullName, 'Student name', 1, 120), address = optionalText(body.address, 'Address', 500) || '', mobile = optionalText(body.mobile, 'Mobile number', 32) || '', house = optionalText(body.house, 'House', 60) || '', dateOfBirth = dateValue(body.dateOfBirth, 'Date of birth', true);
 if (dateOfBirth && dateOfBirth > new Date().toISOString().slice(0, 10)) fail(400, 'Date of birth cannot be in the future.');
 const { data, error } = await db.rpc('principal_update_student', { p_school_id: user.school_id, p_student_id: studentId, p_full_name: fullName, p_address: address, p_mobile: mobile, p_house: house, p_date_of_birth: dateOfBirth });
 if (error || !data?.ok) throw new Error('Student details could not be updated.');
 await audit(db, user, 'student_updated_by_teacher', 'student', studentId, {});
 return json(res, 200, { ok: true, message: 'Student details updated.' });
 } if (action === 'teacher_update_attendance') { requireUser(user, ['teacher']);
 const attendanceId = ensureUuid(body.attendanceId, 'Attendance record');
 const old = await queryOne(db.from('attendance').select('id,class_id,student_id,status,attendance_date').eq('school_id', user.school_id).eq('id', attendanceId).maybeSingle(), 'teacher attendance update lookup');
 if (!old) fail(404, 'Attendance record not found.');
 await assertCanEditClass(db, user, old.class_id);
 const patch = {};
 if (body.status !== undefined) { if (!['present','absent','late','excused'].includes(body.status)) fail(400, 'Choose a valid attendance status.');
 patch.status = body.status;
 } if (body.remarks !== undefined) patch.remarks = optionalText(body.remarks, 'Attendance remark', 500);
 if (!Object.keys(patch).length) fail(400, 'Provide a field to update.');
 const { data, error } = await db.from('attendance').update(patch).eq('school_id', user.school_id).eq('id', attendanceId).select('id,student_id,status,attendance_date,remarks').maybeSingle();
 if (error) throw new Error('Attendance update failed.');
 if (!data) fail(404, 'Attendance record not found.');
 let notifReport = null;
 if (patch.status !== undefined && old.status !== data.status) notifReport = await createAttendanceNotifications(db, user.school_id, old.class_id, data.attendance_date, [data], user);
 await audit(db, user, 'attendance_updated_by_teacher', 'attendance', attendanceId, {});
 return json(res, 200, { ok: true, attendance: data, ...(notifReport ? { notifications: notifReport, warning: notifReport.warning || undefined } : {}) });
 } if (action === 'teacher_update_score') { requireUser(user, ['teacher']);
 const scoreId = ensureUuid(body.scoreId, 'Score record');
 const old = await queryOne(db.from('assessment_scores').select('id,class_id,assessment_id,student_id').eq('school_id', user.school_id).eq('id', scoreId).maybeSingle(), 'teacher score update lookup');
 if (!old) fail(404, 'Score record not found.');
 const a = await queryOne(db.from('assessments').select('subject_id,name,assessment_date,total_marks').eq('id', old.assessment_id).eq('school_id', user.school_id).single(), 'teacher score assessment');
 if (!(await teacherHasSubjectRole(db, user, old.class_id, a.subject_id))) fail(403, 'You are not the appointed teacher for this assessment subject.');
 await assertCanEditClass(db, user, old.class_id, a.subject_id);
 const patch = {};
 if (body.obtainedMarks !== undefined) patch.obtained_marks = numeric(body.obtainedMarks, 'Obtained marks', 0, Number(a.total_marks));
 if (body.remarks !== undefined) patch.score_remarks = optionalText(body.remarks, 'Score remark', 500);
 if (!Object.keys(patch).length) fail(400, 'Provide a field to update.');
 const { data, error } = await db.from('assessment_scores').update(patch).eq('school_id', user.school_id).eq('id', scoreId).select('id,obtained_marks,score_remarks').maybeSingle();
 if (error) throw new Error('Score update failed.');
 if (!data) fail(404, 'Score record not found.');
 await audit(db, user, 'score_updated_by_teacher', 'assessment_score', scoreId, {});
 if (old.student_id) {
   const aName = safeText(a.name || 'Assessment', 80);
   const aTotal = Number(a.total_marks);
   const pct = aTotal > 0 ? Math.round((Number(data.obtained_marks) / aTotal) * 100) : 0;
   await notifyStudentsAndParents(db, {
     schoolId: user.school_id, studentIds: [old.student_id], category: 'marks', eventDate: a.assessment_date,
     buildForStudent: () => ({ title: `Marks Updated: ${aName}`, body: `Your updated score in ${aName} is ${data.obtained_marks} / ${aTotal} (${pct}%).` }),
     buildForParent: ({ studentName }) => ({ title: `Marks Updated: ${studentName}`, body: `${studentName}'s updated score in ${aName} is ${data.obtained_marks} / ${aTotal} (${pct}%).` })
   });
 }
 return json(res, 200, { ok: true, score: data });
 } if (action === 'teacher_update_assessment') { requireUser(user, ['teacher']);
 const assessmentId = ensureUuid(body.assessmentId, 'Assessment');
 const old = await queryOne(db.from('assessments').select('id,class_id,subject_id,total_marks').eq('school_id', user.school_id).eq('id', assessmentId).maybeSingle(), 'teacher assessment update lookup');
 if (!old) fail(404, 'Assessment not found.');
 await assertCanEditClass(db, user, old.class_id, old.subject_id);
 const patch = {};
 if (body.name !== undefined) patch.name = textField(body.name, 'Assessment name', 1, 120);
 if (body.date !== undefined) patch.assessment_date = dateValue(body.date, 'Assessment date');
 if (body.totalMarks !== undefined) { const total = numeric(body.totalMarks, 'Total marks', 0.01, 1000000);
 const conflicting = await queryRows(db.from('assessment_scores').select('obtained_marks').eq('school_id', user.school_id).eq('assessment_id', assessmentId).limit(2000), 'teacher assessment mark guard');
 if (conflicting.some(x => Number(x.obtained_marks) > total)) fail(409, 'Total marks cannot be lower than an existing score.');
 patch.total_marks = total;
 } if (!Object.keys(patch).length) fail(400, 'Provide a field to update.');
 const { data, error } = await db.from('assessments').update(patch).eq('school_id', user.school_id).eq('id', assessmentId).select('id,name,assessment_date,total_marks').maybeSingle();
 if (error) throw new Error('Assessment update failed.');
 if (!data) fail(404, 'Assessment not found.');
 await audit(db, user, 'assessment_updated_by_teacher', 'assessment', assessmentId, {});
 return json(res, 200, { ok: true, assessment: data });
 } if (action === 'teacher_update_remark') { requireUser(user, ['teacher']);
 const remarkId = ensureUuid(body.remarkId, 'Remark');
 const old = await queryOne(db.from('student_remarks').select('id,class_id,student_id').eq('school_id', user.school_id).eq('id', remarkId).maybeSingle(), 'teacher remark update lookup');
 if (!old) fail(404, 'Remark not found.');
 await assertCanEditClass(db, user, old.class_id);
 const patch = {};
 if (body.note !== undefined) patch.note = textField(body.note, 'Remark', 1, 2000);
 if (body.category !== undefined) { if (!['overall','strength','weakness','test','exam'].includes(body.category)) fail(400, 'Choose a valid remark type.');
 patch.category = body.category;
 } if (!Object.keys(patch).length) fail(400, 'Provide a field to update.');
 const { data, error } = await db.from('student_remarks').update(patch).eq('school_id', user.school_id).eq('id', remarkId).select('id,note,category').maybeSingle();
 if (error) throw new Error('Remark update failed.');
 if (!data) fail(404, 'Remark not found.');
 await audit(db, user, 'remark_updated_by_teacher', 'student_remark', remarkId, {});
 return json(res, 200, { ok: true, remark: data });
 } if (action === 'principal_update_student') { requireUser(user,['principal']);
 const studentId=ensureUuid(body.studentId,'Student');
 const fullName=textField(body.fullName,'Student name',1,120),address=optionalText(body.address,'Address',500)||'', mobile=optionalText(body.mobile,'Mobile number',32)||'', house=optionalText(body.house,'House',60)||'', dateOfBirth=dateValue(body.dateOfBirth,'Date of birth',true);
 if(dateOfBirth && dateOfBirth>new Date().toISOString().slice(0,10))fail(400,'Date of birth cannot be in the future.');
 const {data,error}=await db.rpc('principal_update_student', {p_school_id:user.school_id,p_student_id:studentId,p_full_name:fullName,p_address:address,p_mobile:mobile,p_house:house,p_date_of_birth:dateOfBirth});
 if(error)throw new Error('student update failed');
 if(!data||data.ok!==true)fail(404,'Student not found in this school.');
 await audit(db,user,'student_updated','student',studentId,{});
 return json(res,200,{ok:true,message:'Student details updated.'});
 } if (action === 'principal_update_attendance') { requireUser(user,['principal']);
 const attendanceId=ensureUuid(body.attendanceId,'Attendance record');
 const patch={};
 if(body.status!==undefined){if(!['present','absent','late','excused'].includes(body.status))fail(400,'Choose a valid attendance status.');
patch.status=body.status;
} if(body.remarks!==undefined)patch.remarks=optionalText(body.remarks,'Attendance remark',500);
 if(!Object.keys(patch).length)fail(400,'Provide a field to update.');
 const { data, error } = await db.from('attendance').update(patch).eq('id', attendanceId).eq('school_id',user.school_id).select('id,student_id,class_id,attendance_date,status,remarks').maybeSingle();
 if (error) throw new Error('attendance update failed');
 if (!data) fail(404, 'Attendance record not found.');
 await audit(db, user, 'attendance_updated', 'attendance', attendanceId, {});
 if (patch.status) { await createAttendanceNotifications(db, user.school_id, data.class_id, data.attendance_date, [data]);
 } return json(res, 200, { ok: true, attendance: data });
 } if (action === 'principal_update_score') { requireUser(user,['principal']);
 const scoreId=ensureUuid(body.scoreId,'Score record');
 const patch={};
 if(body.obtainedMarks!==undefined){const score=await queryOne(db.from('assessment_scores' ).select('assessment_id').eq('id',scoreId).eq('school_id',user.school_id).maybeSingle(),'score lookup');
if(!score)fail(404,'Score record not found.');
const a=await queryOne(db.from('assessments').select('total_marks').eq('id',score.assessment_id).eq('school_id',user.school_id).single(),'score total lookup');
patch.obtained_marks=numeric(body.obtainedMarks,'Obtained marks',0,a.total_marks);
} if(body.remarks!==undefined)patch.score_remarks=optionalText(body.remarks,'Score remark',500);
if(!Object.keys(patch).length)fail(400,'Provide a field to update.');
 const {data,error}=await db.from('assessment_scores').update(patch).eq('id',scoreId).eq('school_id',user.school_id).select('id,obtained_marks,score_remarks').maybeSingle();
if(error){if(error.message?.includes('Obtained marks exceed'))fail(400,'Obtained marks cannot exceed total marks.');
throw new Error('score update failed');
}if(!data)fail(404,'Score record not found.');
await audit(db,user,'score_updated','assessment_score',scoreId,{});
try {
  const sRow = await queryOne(db.from('assessment_scores').select('student_id,assessment_id').eq('id', scoreId).eq('school_id', user.school_id).maybeSingle(), 'notif p score');
  if (sRow?.student_id) {
    const aRow = await queryOne(db.from('assessments').select('name,assessment_date,total_marks').eq('id', sRow.assessment_id).eq('school_id', user.school_id).maybeSingle(), 'notif p assess');
    const aName = safeText(aRow?.name || 'Assessment', 80);
    const aTotal = Number(aRow?.total_marks || 0);
    const pct = aTotal > 0 ? Math.round((Number(data.obtained_marks) / aTotal) * 100) : 0;
    await notifyStudentsAndParents(db, {
      schoolId: user.school_id, studentIds: [sRow.student_id], category: 'marks', eventDate: aRow?.assessment_date,
      buildForStudent: () => ({ title: `Marks Updated: ${aName}`, body: `Your updated score in ${aName} is ${data.obtained_marks}${aTotal ? ` / ${aTotal} (${pct}%)` : ''}.` }),
      buildForParent: ({ studentName }) => ({ title: `Marks Updated: ${studentName}`, body: `${studentName}'s updated score in ${aName} is ${data.obtained_marks}${aTotal ? ` / ${aTotal} (${pct}%)` : ''}.` })
    });
  }
} catch {}
return json(res,200,{ok:true,score:data});
 } if (action === 'principal_update_assessment') { requireUser(user,['principal']);
 const assessmentId=ensureUuid(body.assessmentId,'Assessment');
 const patch={};
 if(body.name!==undefined)patch.name=textField(body.name,'Assessment name',1,120);
if(body.date!==undefined)patch.assessment_date=dateValue(body.date,'Assessment date');
 if(body.totalMarks!==undefined){const total=numeric(body.totalMarks,'Total marks',0.01,1000000);
const scoreRows=await queryRows(db.from('assessment_scores').select('obtained_marks').eq('school_id',user.school_id ).eq('assessment_id',assessmentId).limit(1000),'assessment score check');
if(scoreRows.some(s=>Number(s.obtained_marks)>total))fail(409,'Total marks cannot be lower than a score already recorded. Correct those scores first.');
patch.total_marks=total;
} if(!Object.keys(patch).length)fail(400,'Provide a field to update.');
const {data,error}=await db.from('assessments').update(patch).eq('id',assessmentId).eq('school_id',user.school_id).select('id,name,assessment_date,total_marks').maybeSingle();
if(error){if(error.message?.includes('New total marks would be lower'))fail(409,'Total marks cannot be lower than a score already recorded. Correct those scores first.');
throw new Error('assessment update failed');
}if(!data)fail(404,'Assessment not found.');
await audit(db,user,'assessment_updated','assessment',assessmentId,{});
return json(res,200,{ok:true,assessment:data});
 } if (action === 'principal_update_remark') { requireUser(user,['principal']);
 const remarkId=ensureUuid(body.remarkId,'Remark');
 const patch={};
 if(body.note!==undefined)patch.note=textField(body.note,'Remark',1,2000);
if(body.category!==undefined){if (!['overall','strength','weakness','test','exam'].includes(body.category))fail(400,'Choose a valid remark type.');
patch.category=body.category;
}if(!Object.keys(patch).length)fail(400,'Provide a field to update.');
 const {data,error}=await db.from('student_remarks').update(patch).eq('id',remarkId).eq('school_id',user.school_id).select('id,note,category').maybeSingle();
if(error)throw new Error('remark update failed');
if(!data)fail(404,'Remark not found.');
await audit(db,user,'remark_updated','student_remark',remarkId,{});
return json(res,200,{ok:true,remark:data});
 } if (action === 'principal_set_user_active') { requireUser(user,['principal']);
 const targetId=ensureUuid(body.userId,'User');
if(typeof body.active!=='boolean')fail(400,'Active status is required.');
 const {data,error}=await db.from('school_users').update({active:body.active}).eq('id',targetId).eq('school_id',user.school_id).in('role',['teacher','student']).select('id,role,full_name,active').maybeSingle();
if(error)throw new Error('user status update failed');
if(!data)fail(404,'Teacher or student not found.');
 if(!body.active)await db.from('login_sessions').delete().eq('user_id',targetId);
 await audit(db,user,body.active?'user_activated':'user_deactivated','school_user',targetId,{});
return json(res,200,{ok:true,user:data});
 } if (action === 'check_notifications') {
   const ALL_ROLES = ['principal', 'teacher', 'student', 'parent', 'librarian', 'accountant', 'transport_manager', 'hr_manager', 'admissions_officer', 'staff'];
   requireUser(user, ALL_ROLES);
   await rateLimit(`notif:check:user:${user.id}`, 120, 60);
   const since = body.since ? strictIsoDateTime(String(body.since)) : null;

   let notifQuery = db.from('user_notifications')
     .select('id,student_id,title,body,attendance_date,status,is_read,created_at')
     .eq('school_id', user.school_id)
     .eq('user_id', user.id)
     .eq('is_read', false)
     .order('created_at', { ascending: false })
     .limit(25);
   if (since) notifQuery = notifQuery.gt('created_at', since);
   let unread = [];
   try {
     const { data } = await notifQuery;
     if (Array.isArray(data)) unread = data;
   } catch {}

   if (unread.length && body.markRead === true) {
     const ids = unread.map(n => n.id);
     try { await db.from('user_notifications').update({ is_read: true }).in('id', ids).eq('school_id', user.school_id).eq('user_id', user.id); } catch {}
   }

   // Live attendance fallback applies strictly to parents and students
   let liveAttendance = [];
   if (user.role === 'parent' || user.role === 'student') {
     let targetStudentIds = [];
     if (user.role === 'parent') {
       try {
         const { data: links, error: linksError } = await db.from('parent_student_links')
           .select('student_id').eq('school_id', user.school_id).eq('parent_id', user.id);
         if (linksError) throw new Error('parent notification links lookup failed');
         if (Array.isArray(links)) targetStudentIds = links.map(link => link.student_id).filter(Boolean);
       } catch {
         console.error('[ArixSchool notifications] Parent links lookup failed');
         targetStudentIds = [];
       }
     } else {
       targetStudentIds = [user.id];
     }
     if (targetStudentIds.length) {
       const [attRows, stuRows, clsRows] = await Promise.all([
         chunkedInQuery(targetStudentIds, (batch) => queryRows(db.from('attendance').select('id,student_id,class_id,attendance_date,status,created_at').eq('school_id', user.school_id).eq('attendance_date', new Date().toISOString().slice(0, 10)).in('student_id', batch).order('created_at', { ascending: false }).limit(20), 'live att poll')),
         chunkedInQuery(targetStudentIds, (batch) => queryRows(db.from('school_users').select('id,full_name').eq('school_id', user.school_id).in('id', batch).limit(100), 'live stu names')),
         queryRows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).limit(500), 'live cls names')
       ]);
       const nameMap = new Map(stuRows.map(s => [s.id, s.full_name]));
       const clsMap = new Map(clsRows.map(c => [c.id, `${c.name}${c.section ? ' ' + c.section : ''}`]));
       liveAttendance = attRows.map(a => {
         const childName = nameMap.get(a.student_id) || 'Student';
         const className = clsMap.get(a.class_id) || 'Class';
         const st = String(a.status || 'present').toLowerCase();
         return {
           id: `att-${a.id}-${a.status}`, studentId: a.student_id, studentName: childName, className,
           date: a.attendance_date, status: st, createdAt: a.created_at,
           title: user.role === 'parent' ? `Attendance: ${childName} (${className})` : `Attendance Marked: ${st.toUpperCase()}`,
           body: user.role === 'parent' ? `Your child ${childName} (${className}) is ${st} today in school.` : `Your attendance is marked ${st} today in school (${childName} - ${className}).`
         };
       });
     }
   }

   const unreadCount = await Promise.resolve(db.from('user_notifications').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('user_id', user.id).eq('is_read', false)).then(r => r.count || 0).catch(() => unread.length);
   return json(res, 200, { ok: true, notifications: unread, unreadCount, liveAttendance, serverTime: new Date().toISOString() });
 } if (action === 'list_notifications') {
   const ALL_ROLES = ['principal', 'teacher', 'student', 'parent', 'librarian', 'accountant', 'transport_manager', 'hr_manager', 'admissions_officer', 'staff'];
   requireUser(user, ALL_ROLES);
   await rateLimit(`notif:list:user:${user.id}`, 120, 60);
   const limit = Math.min(80, Math.max(1, Number.parseInt(body.limit, 10) || 40));
   const category = body.category ? textField(body.category, 'Category', 1, 32).toLowerCase() : null;
   let q = db.from('user_notifications')
     .select('id,student_id,title,body,attendance_date,status,is_read,created_at')
     .eq('school_id', user.school_id)
     .eq('user_id', user.id)
     .order('created_at', { ascending: false })
     .limit(limit);
   if (body.unreadOnly === true) q = q.eq('is_read', false);
   if (category && category !== 'all') {
     if (category === 'attendance') q = q.in('status', ['present', 'absent', 'late', 'excused', 'attendance']);
     else q = q.eq('status', category);
   }
   const [rowsRes, unreadCount] = await Promise.all([
     Promise.resolve(q).then(r => r.data || []).catch(() => []),
     Promise.resolve(db.from('user_notifications').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('user_id', user.id).eq('is_read', false)).then(r => r.count || 0).catch(() => 0)
   ]);
   return json(res, 200, { ok: true, notifications: rowsRes, unreadCount, serverTime: new Date().toISOString() });
 } if (action === 'mark_notifications_read') {
   const ALL_ROLES = ['principal', 'teacher', 'student', 'parent', 'librarian', 'accountant', 'transport_manager', 'hr_manager', 'admissions_officer', 'staff'];
   requireUser(user, ALL_ROLES);
   if (body.all === true) {
     await db.from('user_notifications').update({ is_read: true }).eq('school_id', user.school_id).eq('user_id', user.id).eq('is_read', false);
     maybePruneNotificationsBackground(db, user.school_id);
     return json(res, 200, { ok: true, unreadCount: 0 });
   }
   const ids = Array.isArray(body.ids) ? body.ids.filter(id => validUuid(id)).slice(0, 100) : [];
   if (ids.length) {
     await db.from('user_notifications').update({ is_read: true }).eq('school_id', user.school_id).eq('user_id', user.id).in('id', ids);
   }
   const unreadCount = await Promise.resolve(db.from('user_notifications').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('user_id', user.id).eq('is_read', false)).then(r => r.count || 0).catch(() => 0);
   return json(res, 200, { ok: true, unreadCount });
 } fail(400, 'Unknown school action.');
 } module.exports = async function backendHandler(req, res) { try { return await handle(req, res);
 } catch (error) { return sendError(res, error);
 } };

