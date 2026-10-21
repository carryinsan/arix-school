'use strict';
const {
  fail, getClient, assertSecrets, json, parseBody, assertPost, assertOrigin,
  clientIp, rateLimit, hashPassword, randomId, randomPassword, getSessionUser,
  requireUser, textField, validUuid, audit, sendError
} = require('../lib/security');

function ensureUuid(value, label) { if (!validUuid(value)) fail(400, `${label} is invalid.`); return value; }
function dateValue(value, label = 'Date', optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(400, `${label} must be a valid date.`);
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) fail(400, `${label} must be a valid date.`);
  return value;
}
function numeric(value, label, min, max) {
  if ((typeof value !== 'string' && typeof value !== 'number') || (typeof value === 'string' && !value.trim())) {
    fail(400, `${label} must be between ${min} and ${max}.`);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) fail(400, `${label} must be between ${min} and ${max}.`);
  return Math.round(n * 100) / 100;
}
function optionalText(value, label, max) { return textField(value, label, 1, max, true); }
async function queryRows(query, label) {
  const { data, error } = await query;
  if (error) { console.error(`[ArixSchool DB] ${label}:`, error.code || error.message); throw new Error(`${label} failed`); }
  return data || [];
}
async function queryOne(query, label) {
  const { data, error } = await query;
  if (error) { console.error(`[ArixSchool DB] ${label}:`, error.code || error.message); throw new Error(`${label} failed`); }
  return data;
}
async function classExists(db, user, classId) {
  ensureUuid(classId, 'Class');
  const row = await queryOne(db.from('school_classes').select('id,name,section,school_id').eq('id', classId).eq('school_id', user.school_id).maybeSingle(), 'class lookup');
  if (!row) fail(404, 'That class could not be found in this school.');
  return row;
}
async function teacherHasClassRole(db, user, classId) {
  const row = await queryOne(db.from('teacher_class_assignments').select('id').eq('school_id', user.school_id).eq('class_id', classId).eq('teacher_id', user.id).maybeSingle(), 'class permission lookup');
  return Boolean(row);
}
async function teacherHasSubjectRole(db, user, classId, subjectId) {
  if (!subjectId) return false;
  const row = await queryOne(db.from('school_subjects').select('id').eq('school_id', user.school_id).eq('class_id', classId).eq('id', subjectId).eq('teacher_id', user.id).maybeSingle(), 'subject permission lookup');
  return Boolean(row);
}
async function assertClassRead(db, user, classId) {
  const cls = await classExists(db, user, classId);
  if (user.role === 'principal') return cls;
  if (user.role === 'student') {
    const profile = await queryOne(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', user.id).maybeSingle(), 'student class lookup');
    if (!profile || profile.class_id !== classId) fail(403, 'You do not have access to that class.');
    return cls;
  }
  if (user.role === 'teacher') {
    const [classRole, subjectRows] = await Promise.all([
      teacherHasClassRole(db, user, classId),
      queryRows(db.from('school_subjects').select('id').eq('school_id', user.school_id).eq('class_id', classId).eq('teacher_id', user.id).limit(100), 'subject access lookup')
    ]);
    if (!classRole && subjectRows.length === 0) fail(403, 'That class is not allocated to your account.');
    return cls;
  }
  fail(403, 'You do not have access to that class.');
}
async function assertCanTeachClass(db, user, classId, subjectId = null, classTeacherOnly = false, subjectTeacherOnly = false) {
  const cls = await classExists(db, user, classId);
  if (user.role === 'principal') return cls;
  requireUser(user, ['teacher']);
  const isClassTeacher = await teacherHasClassRole(db, user, classId);
  if (classTeacherOnly) {
    if (!isClassTeacher) fail(403, 'This action is available to the teacher appointed to the class.');
  } else if (subjectTeacherOnly) {
    if (!(await teacherHasSubjectRole(db, user, classId, subjectId))) fail(403, 'You are not the appointed teacher for this subject.');
  } else if (!isClassTeacher && !(await teacherHasSubjectRole(db, user, classId, subjectId))) {
    fail(403, 'You are not assigned to this class or subject.');
  }
  return cls;
}
async function accessibleClassIds(db, user) {
  if (user.role === 'principal') {
    const classes = await queryRows(db.from('school_classes').select('id').eq('school_id', user.school_id).limit(1000), 'class list');
    return classes.map(x => x.id);
  }
  if (user.role === 'student') {
    const profile = await queryOne(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', user.id).maybeSingle(), 'student class lookup');
    return profile ? [profile.class_id] : [];
  }
  const [classAssignments, subjects] = await Promise.all([
    queryRows(db.from('teacher_class_assignments').select('class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher class assignments'),
    queryRows(db.from('school_subjects').select('class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher subject assignments')
  ]);
  return [...new Set([...classAssignments.map(x => x.class_id), ...subjects.map(x => x.class_id)])];
}
async function getStudentProfile(db, user) {
  return queryOne(db.from('student_profiles').select('user_id,school_id,class_id,address,mobile,house,date_of_birth,created_at').eq('school_id', user.school_id).eq('user_id', user.id).maybeSingle(), 'student profile');
}
async function listStudents(db, user, classId = null, studentId = null) {
  if (user.role === 'student') studentId = user.id;
  let allowedIds = null;
  if (user.role === 'teacher') {
    allowedIds = await accessibleClassIds(db, user);
    if (classId && !allowedIds.includes(classId)) fail(403, 'That class is not allocated to your account.');
  }
  if (classId) await assertClassRead(db, user, classId);
  if (studentId && !validUuid(studentId)) fail(400, 'Student ID is invalid.');
  if (studentId && user.role === 'teacher') {
    const targetProfile = await queryOne(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', studentId).maybeSingle(), 'student scope validation');
    if (!targetProfile || !allowedIds.includes(targetProfile.class_id)) fail(403, 'That student is not in an allocated class.');
    if (classId && targetProfile.class_id !== classId) fail(403, 'That student does not belong to the selected class.');
  }
  let profileQuery = db.from('student_profiles').select('user_id,school_id,class_id,address,mobile,house,date_of_birth,created_at').eq('school_id', user.school_id).limit(1000);
  if (classId) profileQuery = profileQuery.eq('class_id', classId);
  if (studentId) profileQuery = profileQuery.eq('user_id', studentId);
  else if (user.role === 'teacher') profileQuery = allowedIds.length ? profileQuery.in('class_id', allowedIds) : null;
  if (user.role === 'principal' && !classId && !studentId) { /* intentionally school-scoped */ }
  const profiles = profileQuery ? await queryRows(profileQuery, 'student profiles') : [];
  const ids = profiles.map(p => p.user_id);
  if (!ids.length) return [];
  const users = await queryRows(db.from('school_users').select('id,login_id,full_name,created_at,active').eq('school_id', user.school_id).eq('role', 'student').in('id', ids).order('full_name').limit(1000), 'student list');
  const classes = await queryRows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).in('id', [...new Set(profiles.map(p => p.class_id))]).limit(1000), 'student class names');
  const profileById = new Map(profiles.map(p => [p.user_id, p]));
  const classById = new Map(classes.map(c => [c.id, c]));
  return users.map(u => ({ ...u, profile: profileById.get(u.id), class: classById.get(profileById.get(u.id)?.class_id) || null }));
}
async function listClasses(db, user) {
  const ids = await accessibleClassIds(db, user);
  if (!ids.length) return [];
  let classQuery = db.from('school_classes').select('id,name,section,created_at').eq('school_id', user.school_id).order('name').limit(1000);
  classQuery = user.role === 'principal' ? classQuery : classQuery.in('id', ids);
  const classes = await queryRows(classQuery, 'classes');
  const classIds = classes.map(c => c.id);
  if (!classIds.length) return [];
  const [subjects, assignments, teachers] = await Promise.all([
    queryRows(db.from('school_subjects').select('id,class_id,name,teacher_id,display_order').eq('school_id', user.school_id).in('class_id', classIds).order('display_order').order('name').limit(2000), 'subjects'),
    queryRows(db.from('teacher_class_assignments').select('class_id,teacher_id').eq('school_id', user.school_id).in('class_id', classIds).limit(2000), 'class assignments'),
    queryRows(db.from('school_users').select('id,full_name,login_id').eq('school_id', user.school_id).eq('role', 'teacher').limit(1000), 'teachers')
  ]);
  const teacherById = new Map(teachers.map(t => [t.id, t]));
  return classes.map(c => ({
    ...c,
    subjects: subjects.filter(s => s.class_id === c.id).map(s => ({ ...s, teacher: teacherById.get(s.teacher_id) || null })),
    teachers: assignments.filter(a => a.class_id === c.id).map(a => teacherById.get(a.teacher_id)).filter(Boolean)
  }));
}
async function insertTeacher(db, user, fullName) {
  for (let i = 0; i < 4; i++) {
    const loginId = randomId('TCH-', 7);
    const password = randomPassword(18);
    const hash = await hashPassword(password);
    const { data, error } = await db.from('school_users').insert({ school_id: user.school_id, role: 'teacher', login_id: loginId, full_name: fullName, password_salt: hash.password_salt, password_hash: hash.password_hash }).select('id,login_id,full_name,created_at').single();
    if (!error) {
      await audit(db, user, 'teacher_created', 'school_user', data.id, { loginId });
      return { teacher: data, credentials: { loginId, password } };
    }
    if (error.code !== '23505') { console.error('[ArixSchool DB] teacher insert:', error.code || error.message); throw new Error('teacher creation failed'); }
  }
  fail(503, 'Could not generate a unique teacher ID. Please try again.');
}
async function createStudent(db, user, body) {
  const classId = ensureUuid(body.classId, 'Class');
  await assertCanTeachClass(db, user, classId, null, user.role === 'teacher');
  const fullName = textField(body.fullName, 'Student name', 1, 120);
  const address = optionalText(body.address, 'Address', 500) || '';
  const mobile = optionalText(body.mobile, 'Mobile number', 32) || '';
  const house = optionalText(body.house, 'House', 60) || '';
  const dateOfBirth = dateValue(body.dateOfBirth, 'Date of birth', true);
  if (dateOfBirth && dateOfBirth > new Date().toISOString().slice(0, 10)) fail(400, 'Date of birth cannot be in the future.');
  for (let i = 0; i < 4; i++) {
    const loginId = randomId('ARX-STU-', 6);
    const password = randomPassword(18);
    const hashed = await hashPassword(password);
    const { data, error } = await db.rpc('create_student_account', {
      p_school_id: user.school_id, p_class_id: classId, p_created_by: user.id, p_login_id: loginId,
      p_full_name: fullName, p_password_salt: hashed.password_salt, p_password_hash: hashed.password_hash,
      p_address: address, p_mobile: mobile, p_house: house, p_date_of_birth: dateOfBirth
    });
    if (error) { console.error('[ArixSchool DB] student creation:', error.code || error.message); throw new Error('student creation failed'); }
    if (data && data.ok) {
      await audit(db, user, 'student_created', 'student', data.user_id, { classId, loginId });
      return { student: { id: data.user_id, loginId, fullName, classId }, credentials: { loginId, password } };
    }
    if (data && data.error === 'credential_conflict') continue;
    fail(400, 'Student could not be created. Check the class and try again.');
  }
  fail(503, 'Could not generate a unique student ID. Please try again.');
}
async function dashboard(db, user) {
  const school = await queryOne(db.from('schools').select('id,school_code,name,created_at').eq('id', user.school_id).single(), 'school');
  if (user.role === 'student') {
    const profile = await getStudentProfile(db, user);
    if (!profile) fail(404, 'Student profile was not found. Contact the school office.');
    const [attendance, scores, remarks, classRow] = await Promise.all([
      queryRows(db.from('attendance').select('attendance_date,status').eq('school_id', user.school_id).eq('student_id', user.id).order('attendance_date', { ascending: false }).limit(500), 'student attendance'),
      queryRows(db.from('assessment_scores').select('id,assessment_id,obtained_marks,score_remarks,created_at').eq('school_id', user.school_id).eq('student_id', user.id).order('created_at', { ascending: false }).limit(500), 'student scores'),
      queryRows(db.from('student_remarks').select('id,category,note,assessment_id,created_at').eq('school_id', user.school_id).eq('student_id', user.id).order('created_at', { ascending: false }).limit(300), 'student remarks'),
      queryOne(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).eq('id', profile.class_id).single(), 'student class')
    ]);
    const assessmentIds = [...new Set([...scores.map(s => s.assessment_id), ...remarks.map(r => r.assessment_id).filter(Boolean)])];
    const assessments = assessmentIds.length ? await queryRows(db.from('assessments').select('id,name,assessment_type,assessment_date,total_marks,subject_id').eq('school_id', user.school_id).in('id', assessmentIds).limit(500), 'student assessments') : [];
    const subjectIds = [...new Set(assessments.map(a => a.subject_id))];
    const subjects = subjectIds.length ? await queryRows(db.from('school_subjects').select('id,name').eq('school_id', user.school_id).in('id', subjectIds).limit(500), 'student subjects') : [];
    const assessmentById = new Map(assessments.map(a => [a.id, { ...a, subject: subjects.find(s => s.id === a.subject_id)?.name || 'Subject' }]));
    return { school, role: user.role, profile: { ...profile, class: classRow }, counts: { attendanceDays: attendance.length, assessments: scores.length }, attendance, scores: scores.map(s => ({ ...s, assessment: assessmentById.get(s.assessment_id) || null })), assessments: assessments.map(a => ({ ...a, subject: subjects.find(s => s.id === a.subject_id)?.name || 'Subject' })), remarks: remarks.map(r => ({ ...r, assessment: assessmentById.get(r.assessment_id) || null })) };
  }
  const classIds = await accessibleClassIds(db, user);
  const isPrincipal = user.role === 'principal';
  const [classCount, teacherCount, studentCount, assessmentCount, attendanceCount, presentCount, classes] = await Promise.all([
    isPrincipal ? db.from('school_classes').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id) : Promise.resolve({ count: classIds.length, error: null }),
    isPrincipal ? db.from('school_users').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('role', 'teacher') : Promise.resolve({ count: null, error: null }),
    (isPrincipal ? db.from('school_users').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('role', 'student') : (classIds.length ? db.from('student_profiles').select('user_id', { count: 'exact', head: true }).eq('school_id', user.school_id).in('class_id', classIds) : Promise.resolve({ count: 0, error: null }))),
    (isPrincipal ? db.from('assessments').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id) : (classIds.length ? db.from('assessments').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).in('class_id', classIds) : Promise.resolve({ count: 0, error: null }))),
    (classIds.length ? db.from('attendance').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('attendance_date', new Date().toISOString().slice(0,10)).in('class_id', classIds) : Promise.resolve({ count: 0, error: null })),
    (classIds.length ? db.from('attendance').select('id', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('attendance_date', new Date().toISOString().slice(0,10)).eq('status','present').in('class_id', classIds) : Promise.resolve({ count: 0, error: null })),
    listClasses(db, user)
  ]);
  for (const r of [classCount, teacherCount, studentCount, assessmentCount, attendanceCount, presentCount]) if (r.error) throw new Error('dashboard count failed');
  return { school, role: user.role, counts: { classes: classCount.count ?? 0, teachers: teacherCount.count ?? null, students: studentCount.count ?? 0, assessments: assessmentCount.count ?? 0, todayMarked: attendanceCount.count ?? 0, todayPresent: presentCount.count ?? 0 }, classes };
}
async function records(db, user, body) {
  let classId = body.classId ? ensureUuid(body.classId, 'Class') : null;
  let studentId = body.studentId ? ensureUuid(body.studentId, 'Student') : null;
  let classIds;
  if (user.role === 'student') { studentId = user.id; classIds = await accessibleClassIds(db, user); }
  else if (user.role === 'teacher') {
    classIds = await accessibleClassIds(db, user);
    if (classId && !classIds.includes(classId)) fail(403, 'That class is not allocated to your account.');
    if (studentId) {
      const p = await queryOne(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', studentId).maybeSingle(), 'student access');
      if (!p || !classIds.includes(p.class_id)) fail(403, 'That student is not in an allocated class.');
    }
  } else { classIds = await accessibleClassIds(db, user); }
  if (classId) await assertClassRead(db, user, classId);
  const useClassIds = classId ? [classId] : classIds;
  let attendanceQuery = db.from('attendance').select('id,class_id,student_id,attendance_date,status,remarks,marked_by,created_at').eq('school_id', user.school_id).order('attendance_date', { ascending: false }).limit(500);
  let assessmentQuery = db.from('assessments').select('id,class_id,subject_id,assessment_type,name,assessment_date,total_marks,created_by,created_at').eq('school_id', user.school_id).order('assessment_date', { ascending: false }).limit(300);
  let scoresQuery = db.from('assessment_scores').select('id,class_id,assessment_id,student_id,obtained_marks,score_remarks,recorded_by,created_at').eq('school_id', user.school_id).order('created_at', { ascending: false }).limit(1000);
  let remarksQuery = db.from('student_remarks').select('id,class_id,student_id,category,note,assessment_id,created_by,created_at').eq('school_id', user.school_id).order('created_at', { ascending: false }).limit(500);
  if (studentId) {
    attendanceQuery = attendanceQuery.eq('student_id', studentId);
    scoresQuery = scoresQuery.eq('student_id', studentId);
    remarksQuery = remarksQuery.eq('student_id', studentId);
    const profile = await queryOne(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', studentId).maybeSingle(), 'student profile lookup');
    if (profile) assessmentQuery = assessmentQuery.eq('class_id', profile.class_id);
  } else if (useClassIds.length) {
    attendanceQuery = attendanceQuery.in('class_id', useClassIds);
    assessmentQuery = assessmentQuery.in('class_id', useClassIds);
    scoresQuery = scoresQuery.in('class_id', useClassIds);
    remarksQuery = remarksQuery.in('class_id', useClassIds);
  } else {
    return { attendance: [], assessments: [], scores: [], remarks: [], students: [] };
  }
  const from = body.from ? dateValue(body.from, 'Start date') : null;
  const to = body.to ? dateValue(body.to, 'End date') : null;
  if (from && to && from > to) fail(400, 'Start date must be before end date.');
  if (from) { attendanceQuery = attendanceQuery.gte('attendance_date', from); assessmentQuery = assessmentQuery.gte('assessment_date', from); }
  if (to) { attendanceQuery = attendanceQuery.lte('attendance_date', to); assessmentQuery = assessmentQuery.lte('assessment_date', to); }
  const [attendance, assessments, scores, remarks, students] = await Promise.all([
    queryRows(attendanceQuery, 'attendance records'), queryRows(assessmentQuery, 'assessment records'), queryRows(scoresQuery, 'score records'), queryRows(remarksQuery, 'remark records'),
    listStudents(db, user, classId, studentId)
  ]);
  const subjectIds = [...new Set(assessments.map(a => a.subject_id))];
  const assessmentIds = [...new Set([...assessments.map(a => a.id), ...scores.map(s => s.assessment_id), ...remarks.map(r => r.assessment_id).filter(Boolean)])];
  const [subjects, allAssessmentRows, userIds] = await Promise.all([
    subjectIds.length ? queryRows(db.from('school_subjects').select('id,name').eq('school_id', user.school_id).in('id', subjectIds).limit(1000), 'subject labels') : [],
    assessmentIds.length ? queryRows(db.from('assessments').select('id,name,assessment_type,assessment_date,total_marks,subject_id,class_id').eq('school_id', user.school_id).in('id', assessmentIds).limit(1000), 'assessment labels') : [],
    [...new Set([...attendance.map(x=>x.marked_by), ...scores.map(x=>x.recorded_by), ...remarks.map(x=>x.created_by)])]
  ]);
  const moreSubjectIds = [...new Set(allAssessmentRows.map(a => a.subject_id))].filter(id => !subjects.some(s=>s.id===id));
  const moreSubjects = moreSubjectIds.length ? await queryRows(db.from('school_subjects').select('id,name').eq('school_id', user.school_id).in('id', moreSubjectIds).limit(1000), 'score subject labels') : [];
  const subjectById = new Map([...subjects, ...moreSubjects].map(s=>[s.id,s.name]));
  const assessmentById = new Map(allAssessmentRows.map(a=>[a.id,{...a,subject:subjectById.get(a.subject_id)||'Subject'}]));
  const actorById = new Map();
  if (userIds.length) {
    const actors = await queryRows(db.from('school_users').select('id,full_name,role').eq('school_id', user.school_id).in('id', userIds).limit(1000), 'record actor labels');
    actors.forEach(a=>actorById.set(a.id,a));
  }
  return {
    attendance: attendance.map(x=>({...x, studentName: students.find(s=>s.id===x.student_id)?.full_name||'Student', actor:actorById.get(x.marked_by)?.full_name||'School staff'})),
    assessments: assessments.map(a=>({...a, subject:subjectById.get(a.subject_id)||'Subject'})),
    scores: scores.map(s=>({...s, studentName:students.find(x=>x.id===s.student_id)?.full_name||'Student', assessment:assessmentById.get(s.assessment_id)||null, actor:actorById.get(s.recorded_by)?.full_name||'School staff'})),
    remarks: remarks.map(r=>({...r, studentName:students.find(x=>x.id===r.student_id)?.full_name||'Student', actor:actorById.get(r.created_by)?.full_name||'School staff'})),
    students
  };
}
async function handle(req, res) {
  assertPost(req); assertOrigin(req); assertSecrets();
  const body = await parseBody(req); const action = String(body.action || '');
  const db = getClient();
  await rateLimit(`backend:ip:${clientIp(req)}`, 180, 60);
  const user = await getSessionUser(req, db, res);
  requireUser(user);

  if (action === 'dashboard') return json(res, 200, { ok: true, data: await dashboard(db, user) });
  if (action === 'list_classes') return json(res, 200, { ok: true, classes: await listClasses(db, user) });
  if (action === 'list_teachers') {
    requireUser(user, ['principal']);
    const teachers = await queryRows(db.from('school_users').select('id,login_id,full_name,active,created_at').eq('school_id', user.school_id).eq('role', 'teacher').order('full_name').limit(1000), 'teacher list');
    const [assignments, subjects] = await Promise.all([
      queryRows(db.from('teacher_class_assignments').select('teacher_id,class_id').eq('school_id', user.school_id).limit(2000), 'teacher assignment list'),
      queryRows(db.from('school_subjects').select('teacher_id,class_id,name').eq('school_id', user.school_id).not('teacher_id','is',null).limit(2000), 'subject assignment list')
    ]);
    const classes = await queryRows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).limit(1000), 'class labels');
    return json(res, 200, { ok: true, teachers: teachers.map(t=>({...t, classes:[...new Set([...assignments.filter(a=>a.teacher_id===t.id).map(a=>classes.find(c=>c.id===a.class_id)).filter(Boolean).map(c=>`${c.name}${c.section?` · ${c.section}`:''}`),...subjects.filter(s=>s.teacher_id===t.id).map(s=>classes.find(c=>c.id===s.class_id)).filter(Boolean).map(c=>`${c.name}${c.section?` · ${c.section}`:''}`)])]})) });
  }
  if (action === 'create_teacher') {
    requireUser(user, ['principal']);
    const fullName = textField(body.fullName, 'Teacher name', 1, 120);
    const result = await insertTeacher(db, user, fullName);
    return json(res, 201, { ok: true, ...result, message: 'Teacher account created. Save these credentials now; the password is shown only once.' });
  }
  if (action === 'principal_update_class') {
    requireUser(user, ['principal']);
    const classId = ensureUuid(body.classId, 'Class');
    const patch = {};
    if (body.name !== undefined) patch.name = textField(body.name, 'Class name', 1, 60);
    if (body.section !== undefined) patch.section = optionalText(body.section, 'Section', 30) || '';
    if (!Object.keys(patch).length) fail(400, 'Provide a class name or section to update.');
    const { data, error } = await db.from('school_classes').update(patch).eq('id', classId).eq('school_id', user.school_id).select('id,name,section').maybeSingle();
    if (error) { if (error.code === '23505') fail(409, 'That class and section already exist.'); throw new Error('class update failed'); }
    if (!data) fail(404, 'Class not found.');
    await audit(db, user, 'class_updated', 'class', classId, {});
    return json(res, 200, { ok: true, class: data });
  }
  if (action === 'create_class') {
    requireUser(user, ['principal']);
    const name = textField(body.name, 'Class name', 1, 60);
    const section = optionalText(body.section, 'Section', 30) || '';
    const { data, error } = await db.from('school_classes').insert({ school_id: user.school_id, name, section }).select('id,name,section,created_at').single();
    if (error) { if (error.code === '23505') fail(409, 'That class and section already exist.'); throw new Error('class creation failed'); }
    await audit(db,user,'class_created','class',data.id,{name,section});
    return json(res,201,{ok:true,class:data});
  }
  if (action === 'assign_class_teacher') {
    requireUser(user, ['principal']);
    const classId=ensureUuid(body.classId,'Class'), teacherId=ensureUuid(body.teacherId,'Teacher');
    await classExists(db,user,classId);
    const teacher=await queryOne(db.from('school_users').select('id,role,active').eq('id',teacherId).eq('school_id',user.school_id).maybeSingle(),'teacher validation');
    if(!teacher || teacher.role!=='teacher' || !teacher.active) fail(400,'Choose an active teacher from this school.');
    const {data,error}=await db.from('teacher_class_assignments').insert({school_id:user.school_id,class_id:classId,teacher_id:teacherId,assigned_by:user.id}).select('id,class_id,teacher_id').single();
    if(error){if(error.code==='23505')fail(409,'This teacher is already allocated to that class.');throw new Error('class teacher assignment failed');}
    await audit(db,user,'class_teacher_assigned','class',classId,{teacherId});
    return json(res,201,{ok:true,assignment:data});
  }
  if (action === 'create_subject') {
    requireUser(user, ['principal']);
    const classId=ensureUuid(body.classId,'Class'); await classExists(db,user,classId);
    const name=textField(body.name,'Subject name',1,100);
    let teacherId=null;
    if(body.teacherId){teacherId=ensureUuid(body.teacherId,'Teacher');const t=await queryOne(db.from('school_users').select('id,role,active').eq('id',teacherId).eq('school_id',user.school_id).maybeSingle(),'subject teacher validation');if(!t||t.role!=='teacher'||!t.active)fail(400,'Choose an active teacher from this school.');}
    const displayOrder=body.displayOrder===undefined?0:Math.round(numeric(body.displayOrder,'Display order',0,10000));
    const {data,error}=await db.from('school_subjects').insert({school_id:user.school_id,class_id:classId,name,teacher_id:teacherId,display_order:displayOrder}).select('id,class_id,name,teacher_id,display_order').single();
    if(error){if(error.code==='23505')fail(409,'That subject already exists in this class.');throw new Error('subject creation failed');}
    await audit(db,user,'subject_created','subject',data.id,{classId,teacherId}); return json(res,201,{ok:true,subject:data});
  }
  if (action === 'principal_update_subject') {
    requireUser(user, ['principal']);
    const subjectId = ensureUuid(body.subjectId, 'Subject');
    const patch = {};
    if (body.name !== undefined) patch.name = textField(body.name, 'Subject name', 1, 100);
    if (Object.prototype.hasOwnProperty.call(body, 'teacherId')) {
      if (body.teacherId) {
        const teacherId = ensureUuid(body.teacherId, 'Teacher');
        const teacher = await queryOne(db.from('school_users').select('id,role,active').eq('id', teacherId).eq('school_id', user.school_id).maybeSingle(), 'subject teacher validation');
        if (!teacher || teacher.role !== 'teacher' || !teacher.active) fail(400, 'Choose an active teacher from this school.');
        patch.teacher_id = teacherId;
      } else patch.teacher_id = null;
    }
    if (!Object.keys(patch).length) fail(400, 'Provide a subject name or teacher allocation to update.');
    const { data, error } = await db.from('school_subjects').update(patch).eq('id', subjectId).eq('school_id', user.school_id).select('id,class_id,name,teacher_id,display_order').maybeSingle();
    if (error) { if (error.code === '23505') fail(409, 'That subject name already exists in this class.'); throw new Error('subject update failed'); }
    if (!data) fail(404, 'Subject not found.');
    await audit(db, user, 'subject_updated', 'subject', subjectId, {});
    return json(res, 200, { ok: true, subject: data });
  }
  if (action === 'assign_subject_teacher') {
    requireUser(user, ['principal']);
    const subjectId=ensureUuid(body.subjectId,'Subject'); let teacherId=null;
    if(body.teacherId){teacherId=ensureUuid(body.teacherId,'Teacher');const t=await queryOne(db.from('school_users').select('id,role,active').eq('id',teacherId).eq('school_id',user.school_id).maybeSingle(),'subject teacher validation');if(!t||t.role!=='teacher'||!t.active)fail(400,'Choose an active teacher from this school.');}
    const {data,error}=await db.from('school_subjects').update({teacher_id:teacherId}).eq('id',subjectId).eq('school_id',user.school_id).select('id,class_id,name,teacher_id').maybeSingle();
    if(error)throw new Error('subject assignment failed'); if(!data)fail(404,'Subject not found.');
    await audit(db,user,'subject_teacher_assigned','subject',subjectId,{teacherId}); return json(res,200,{ok:true,subject:data});
  }
  if (action === 'create_student') {
    requireUser(user, ['principal','teacher']);
    const result=await createStudent(db,user,body);
    return json(res,201,{ok:true,...result,message:'Student account created. Save these credentials now; the password is shown only once.'});
  }
  if (action === 'list_students') {
    const classId=body.classId?ensureUuid(body.classId,'Class'):null;
    const studentId=body.studentId?ensureUuid(body.studentId,'Student'):null;
    const students=await listStudents(db,user,classId,studentId);
    return json(res,200,{ok:true,students});
  }
  if (action === 'mark_attendance') {
    requireUser(user,['principal','teacher']);
    const classId=ensureUuid(body.classId,'Class'); await assertCanTeachClass(db,user,classId,null,user.role==='teacher');
    const attendanceDate=dateValue(body.date,'Attendance date');
    if(!Array.isArray(body.records)||body.records.length<1||body.records.length>250)fail(400,'Select between 1 and 250 students to record attendance.');
    const allowed=new Set(['present','absent','late','excused']); const seen=new Set();
    const records=body.records.map(r=>{
      const studentId=ensureUuid(r.studentId,'Student'); if(seen.has(studentId))fail(400,'A student appears more than once in this attendance form.'); seen.add(studentId);
      const status=String(r.status||''); if(!allowed.has(status))fail(400,'Choose a valid attendance status.');
      return {school_id:user.school_id,class_id:classId,student_id:studentId,attendance_date:attendanceDate,status,remarks:optionalText(r.remarks,'Attendance remark',500),marked_by:user.id};
    });
    const validProfiles=await queryRows(db.from('student_profiles').select('user_id').eq('school_id',user.school_id).eq('class_id',classId).in('user_id',[...seen]).limit(300),'attendance students validation');
    if(validProfiles.length!==seen.size)fail(400,'Every selected student must belong to this class.');
    let result;
    if(user.role==='principal') result=await db.from('attendance').upsert(records,{onConflict:'student_id,attendance_date'}).select('id,student_id,status,attendance_date');
    else result=await db.from('attendance').insert(records).select('id,student_id,status,attendance_date');
    if(result.error){if(result.error.code==='23505')fail(409,'Attendance already exists for at least one student on that date. Ask the principal to correct it if needed.');throw new Error('attendance save failed');}
    await audit(db,user,'attendance_recorded','attendance',null,{classId,date:attendanceDate,count:records.length});
    return json(res,201,{ok:true,saved:result.data?.length||records.length,message:user.role==='teacher'?'Attendance saved. Submitted attendance can be corrected by the principal.':'Attendance saved.'});
  }
  if (action === 'create_assessment') {
    requireUser(user,['principal','teacher']);
    const classId=ensureUuid(body.classId,'Class'), subjectId=ensureUuid(body.subjectId,'Subject');
    await assertCanTeachClass(db,user,classId,subjectId,false,true);
    const subject=await queryOne(db.from('school_subjects').select('id').eq('id',subjectId).eq('class_id',classId).eq('school_id',user.school_id).maybeSingle(),'assessment subject validation');
    if(!subject)fail(400,'Choose a subject belonging to this class.');
    const assessmentType=String(body.assessmentType||''); if(!['test','exam'].includes(assessmentType))fail(400,'Choose test or exam.');
    const name=textField(body.name,'Assessment name',1,120), assessmentDate=dateValue(body.date,'Assessment date'), totalMarks=numeric(body.totalMarks,'Total marks',0.01,1000000);
    const {data,error}=await db.from('assessments').insert({school_id:user.school_id,class_id:classId,subject_id:subjectId,assessment_type:assessmentType,name,assessment_date:assessmentDate,total_marks:totalMarks,created_by:user.id}).select('id,class_id,subject_id,assessment_type,name,assessment_date,total_marks').single();
    if(error)throw new Error('assessment creation failed');
    await audit(db,user,'assessment_created','assessment',data.id,{classId,subjectId,assessmentType});
    return json(res,201,{ok:true,assessment:data});
  }
  if (action === 'save_scores') {
    requireUser(user,['principal','teacher']);
    const assessmentId=ensureUuid(body.assessmentId,'Assessment');
    const assessment=await queryOne(db.from('assessments').select('id,class_id,subject_id,total_marks').eq('id',assessmentId).eq('school_id',user.school_id).maybeSingle(),'assessment validation');
    if(!assessment)fail(404,'Assessment not found.');
    await assertCanTeachClass(db,user,assessment.class_id,assessment.subject_id,false,true);
    if(!Array.isArray(body.records)||body.records.length<1||body.records.length>250)fail(400,'Enter marks for between 1 and 250 students.');
    const seen=new Set();
    const scoreRows=body.records.map(r=>{
      const studentId=ensureUuid(r.studentId,'Student'); if(seen.has(studentId))fail(400,'A student appears more than once.');seen.add(studentId);
      const marks=numeric(r.obtainedMarks,'Obtained marks',0,assessment.total_marks);
      return {school_id:user.school_id,class_id:assessment.class_id,assessment_id:assessmentId,student_id:studentId,obtained_marks:marks,score_remarks:optionalText(r.remarks,'Score remark',500),recorded_by:user.id};
    });
    const profiles=await queryRows(db.from('student_profiles').select('user_id').eq('school_id',user.school_id).eq('class_id',assessment.class_id).in('user_id',[...seen]).limit(300),'score students validation');
    if(profiles.length!==seen.size)fail(400,'Every student must belong to the assessment class.');
    const result=user.role==='principal'
      ? await db.from('assessment_scores').upsert(scoreRows,{onConflict:'assessment_id,student_id'}).select('id,student_id,obtained_marks')
      : await db.from('assessment_scores').insert(scoreRows).select('id,student_id,obtained_marks');
    if(result.error){if(result.error.code==='23505')fail(409,'Marks already exist for at least one student. Ask the principal to correct submitted marks.');if(result.error.message?.includes('Obtained marks exceed'))fail(400,'Obtained marks cannot exceed total marks.');throw new Error('score save failed');}
    await audit(db,user,'scores_recorded','assessment',assessmentId,{count:scoreRows.length,classId:assessment.class_id});
    return json(res,201,{ok:true,saved:result.data?.length||scoreRows.length,message:user.role==='teacher'?'Marks saved. Submitted marks can be corrected by the principal.':'Marks saved.'});
  }
  if (action === 'add_remark') {
    requireUser(user,['principal','teacher']);
    const studentId=ensureUuid(body.studentId,'Student');
    const profile=await queryOne(db.from('student_profiles').select('class_id').eq('school_id',user.school_id).eq('user_id',studentId).maybeSingle(),'remark student');
    if(!profile)fail(404,'Student not found.'); await assertClassRead(db,user,profile.class_id);
    const category=String(body.category||''); if(!['overall','strength','weakness','test','exam'].includes(category))fail(400,'Choose a valid remark type.');
    const note=textField(body.note,'Remark',1,2000); let assessmentId=null;
    if(body.assessmentId){assessmentId=ensureUuid(body.assessmentId,'Assessment');const a=await queryOne(db.from('assessments').select('id,assessment_type').eq('id',assessmentId).eq('school_id',user.school_id).eq('class_id',profile.class_id).maybeSingle(),'remark assessment validation');if(!a)fail(400,'The assessment must belong to the student’s class.');if((category==='test'||category==='exam')&&a.assessment_type!==category)fail(400,'Choose an assessment that matches the remark type.');}
    const {data,error}=await db.from('student_remarks').insert({school_id:user.school_id,class_id:profile.class_id,student_id:studentId,category,note,assessment_id:assessmentId,created_by:user.id}).select('id,category,note,assessment_id,created_at').single();
    if(error)throw new Error('remark creation failed'); await audit(db,user,'remark_added','student_remark',data.id,{category,studentId}); return json(res,201,{ok:true,remark:data});
  }
  if (action === 'records') return json(res,200,{ok:true,data:await records(db,user,body)});
  if (action === 'principal_update_student') {
    requireUser(user,['principal']);
    const studentId=ensureUuid(body.studentId,'Student');
    const fullName=textField(body.fullName,'Student name',1,120), address=optionalText(body.address,'Address',500)||'', mobile=optionalText(body.mobile,'Mobile number',32)||'', house=optionalText(body.house,'House',60)||'', dateOfBirth=dateValue(body.dateOfBirth,'Date of birth',true);
    if(dateOfBirth && dateOfBirth>new Date().toISOString().slice(0,10))fail(400,'Date of birth cannot be in the future.');
    const {data,error}=await db.rpc('principal_update_student', {p_school_id:user.school_id,p_student_id:studentId,p_full_name:fullName,p_address:address,p_mobile:mobile,p_house:house,p_date_of_birth:dateOfBirth});
    if(error)throw new Error('student update failed'); if(!data||data.ok!==true)fail(404,'Student not found in this school.');
    await audit(db,user,'student_updated','student',studentId,{}); return json(res,200,{ok:true,message:'Student details updated.'});
  }
  if (action === 'principal_update_attendance') {
    requireUser(user,['principal']); const attendanceId=ensureUuid(body.attendanceId,'Attendance record');
    const patch={}; if(body.status!==undefined){if(!['present','absent','late','excused'].includes(body.status))fail(400,'Choose a valid attendance status.');patch.status=body.status;}
    if(body.remarks!==undefined)patch.remarks=optionalText(body.remarks,'Attendance remark',500);
    if(!Object.keys(patch).length)fail(400,'Provide a field to update.');
    const {data,error}=await db.from('attendance').update(patch).eq('id',attendanceId).eq('school_id',user.school_id).select('id,status,remarks').maybeSingle();
    if(error)throw new Error('attendance update failed');if(!data)fail(404,'Attendance record not found.');await audit(db,user,'attendance_updated','attendance',attendanceId,{});return json(res,200,{ok:true,attendance:data});
  }
  if (action === 'principal_update_score') {
    requireUser(user,['principal']); const scoreId=ensureUuid(body.scoreId,'Score record');
    const patch={}; if(body.obtainedMarks!==undefined){const score=await queryOne(db.from('assessment_scores').select('assessment_id').eq('id',scoreId).eq('school_id',user.school_id).maybeSingle(),'score lookup');if(!score)fail(404,'Score record not found.');const a=await queryOne(db.from('assessments').select('total_marks').eq('id',score.assessment_id).eq('school_id',user.school_id).single(),'score total lookup');patch.obtained_marks=numeric(body.obtainedMarks,'Obtained marks',0,a.total_marks);}
    if(body.remarks!==undefined)patch.score_remarks=optionalText(body.remarks,'Score remark',500);if(!Object.keys(patch).length)fail(400,'Provide a field to update.');
    const {data,error}=await db.from('assessment_scores').update(patch).eq('id',scoreId).eq('school_id',user.school_id).select('id,obtained_marks,score_remarks').maybeSingle();if(error){if(error.message?.includes('Obtained marks exceed'))fail(400,'Obtained marks cannot exceed total marks.');throw new Error('score update failed');}if(!data)fail(404,'Score record not found.');await audit(db,user,'score_updated','assessment_score',scoreId,{});return json(res,200,{ok:true,score:data});
  }
  if (action === 'principal_update_assessment') {
    requireUser(user,['principal']); const assessmentId=ensureUuid(body.assessmentId,'Assessment'); const patch={};
    if(body.name!==undefined)patch.name=textField(body.name,'Assessment name',1,120);if(body.date!==undefined)patch.assessment_date=dateValue(body.date,'Assessment date');
    if(body.totalMarks!==undefined){const total=numeric(body.totalMarks,'Total marks',0.01,1000000);const scoreRows=await queryRows(db.from('assessment_scores').select('obtained_marks').eq('school_id',user.school_id).eq('assessment_id',assessmentId).limit(1000),'assessment score check');if(scoreRows.some(s=>Number(s.obtained_marks)>total))fail(409,'Total marks cannot be lower than a score already recorded. Correct those scores first.');patch.total_marks=total;}
    if(!Object.keys(patch).length)fail(400,'Provide a field to update.');const {data,error}=await db.from('assessments').update(patch).eq('id',assessmentId).eq('school_id',user.school_id).select('id,name,assessment_date,total_marks').maybeSingle();if(error){if(error.message?.includes('New total marks would be lower'))fail(409,'Total marks cannot be lower than a score already recorded. Correct those scores first.');throw new Error('assessment update failed');}if(!data)fail(404,'Assessment not found.');await audit(db,user,'assessment_updated','assessment',assessmentId,{});return json(res,200,{ok:true,assessment:data});
  }
  if (action === 'principal_update_remark') {
    requireUser(user,['principal']); const remarkId=ensureUuid(body.remarkId,'Remark'); const patch={};
    if(body.note!==undefined)patch.note=textField(body.note,'Remark',1,2000);if(body.category!==undefined){if(!['overall','strength','weakness','test','exam'].includes(body.category))fail(400,'Choose a valid remark type.');patch.category=body.category;}if(!Object.keys(patch).length)fail(400,'Provide a field to update.');
    const {data,error}=await db.from('student_remarks').update(patch).eq('id',remarkId).eq('school_id',user.school_id).select('id,note,category').maybeSingle();if(error)throw new Error('remark update failed');if(!data)fail(404,'Remark not found.');await audit(db,user,'remark_updated','student_remark',remarkId,{});return json(res,200,{ok:true,remark:data});
  }
  if (action === 'principal_set_user_active') {
    requireUser(user,['principal']); const targetId=ensureUuid(body.userId,'User');if(typeof body.active!=='boolean')fail(400,'Active status is required.');
    const {data,error}=await db.from('school_users').update({active:body.active}).eq('id',targetId).eq('school_id',user.school_id).in('role',['teacher','student']).select('id,role,full_name,active').maybeSingle();if(error)throw new Error('user status update failed');if(!data)fail(404,'Teacher or student not found.');
    if(!body.active)await db.from('login_sessions').delete().eq('user_id',targetId);
    await audit(db,user,body.active?'user_activated':'user_deactivated','school_user',targetId,{});return json(res,200,{ok:true,user:data});
  }
  fail(400, 'Unknown school action.');
}
module.exports = async function backendHandler(req, res) {
  try { return await handle(req, res); }
  catch (error) { return sendError(res, error); }
};

