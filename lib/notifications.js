'use strict';

/**
 * Interconnected, privacy-aware notification dispatcher for ArixSchool.
 *
 * Design principles:
 * 1. Strict school_id isolation (zero cross-school data bleed).
 * 2. Strict privacy filtering: ONLY student/parent-appropriate events are dispatched.
 *    Staff-only, teacher-only, draft, moderation, withdrawn, archived, and restricted
 *    records (health_incidents, messages, staff_hr, expenses, question_bank, leave,
 *    visitors, admissions, transport_incidents, inventory, syllabus, alumni, etc.)
 *    are NEVER sent to students or parents.
 * 3. Multi-child clarity: parent notifications always name the child and class.
 * 4. Failsafe: notification dispatch never throws or breaks primary database writes.
 * 5. Schema-compatible: uses only existing columns of `user_notifications`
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
  'events'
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

async function insertBatch(db, rows) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  let inserted = 0;
  const CHUNK = 150;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const slice = rows.slice(i, i + CHUNK);
    try {
      const { error } = await db.from('user_notifications').insert(slice);
      if (error) {
        console.error('[ArixSchool Notifications] Insert chunk failed:', error.code || error.message);
      } else {
        inserted += slice.length;
      }
    } catch (err) {
      console.error('[ArixSchool Notifications] Insert chunk threw:', err && err.message ? err.message : 'error');
    }
  }
  return inserted;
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
    else return 0; // teachers, staff, or unknown audiences NEVER notify students/parents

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
 * Privacy-filtered dispatcher for enterprise module records (api/modules.js).
 * Returns true if notification criteria were met (even if 0 recipients), false if filtered out.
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
    // Only notify when published (or active with no draft status)
    if (dataStatus === 'draft' || status === 'draft') return false;
    return true;
  }
  if (moduleKey === 'report_cards') {
    // STRICT: Only published report cards are disclosed to students & parents
    return dataStatus === 'published' || status === 'published';
  }
  if (moduleKey === 'certificates') {
    // STRICT: Only issued certificates are disclosed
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
    // Only notify if explicitly linked to a student (never staff HR documents)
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

async function notifyForModuleRecord(db, schoolId, moduleKey, record, isUpdate = false) {
  try {
    if (!shouldNotifyModuleRecord(moduleKey, record, isUpdate)) return 0;
    const data = record.data || {};
    const title = safeText(record.title, 100) || 'School update';
    const verb = isUpdate ? 'updated' : 'posted';
    const studentId = record.student_id || data.student_id || null;
    const classId = record.class_id || data.class_id || null;

    if (moduleKey === 'homework' && classId) {
      const subj = safeText(data.subject || 'Subject', 60);
      const due = data.due_date ? ` Due: ${data.due_date}.` : '';
      return await notifyClass(db, {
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
    }

    if (moduleKey === 'timetable' && classId) {
      const subj = safeText(data.subject || 'Class', 60);
      const day = safeText(data.day_of_week || '', 20);
      const time = data.start_time ? ` (${data.start_time}${data.end_time ? '–' + data.end_time : ''})` : '';
      return await notifyClass(db, {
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
    }

    if (moduleKey === 'substitutions' && classId) {
      const subj = safeText(data.subject || 'Period', 60);
      const subTeacher = safeText(data.substitute_teacher || 'Substitute teacher', 80);
      const period = safeText(data.period_label || '', 30);
      return await notifyClass(db, {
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
    }

    if (moduleKey === 'resources') {
      const subj = safeText(data.subject || 'Study Material', 60);
      if (classId) {
        return await notifyClass(db, {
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
      }
      const aud = String(data.audience || 'school').toLowerCase();
      return await notifySchoolAudience(db, {
        schoolId,
        audience: aud === 'parent' ? 'parents' : aud === 'student' ? 'students' : 'whole_school',
        category: 'resource',
        title: `Study Resource: ${subj}`,
        body: `${title} is now available in Learning Resources.`
      });
    }

    if (moduleKey === 'report_cards' && studentId) {
      const term = safeText(data.term || 'Term', 50);
      const grade = data.grade ? ` Grade: ${safeText(data.grade, 20)}.` : '';
      return await notifyStudentsAndParents(db, {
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
    }

    if (moduleKey === 'remedial' && studentId) {
      const subj = safeText(data.subject || 'Learning Support', 60);
      return await notifyStudentsAndParents(db, {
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
    }

    if (moduleKey === 'transport' && studentId) {
      const route = safeText(data.route_name || title, 80);
      const stop = data.stop_name ? ` Stop: ${safeText(data.stop_name, 60)}.` : '';
      const pickup = data.pickup_time ? ` Pickup: ${data.pickup_time}.` : '';
      return await notifyStudentsAndParents(db, {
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
    }

    if (moduleKey === 'certificates' && studentId) {
      const certType = safeText(data.certificate_type || 'Certificate', 80);
      return await notifyStudentsAndParents(db, {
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
    }

    if (moduleKey === 'documents' && studentId) {
      const docType = safeText(data.document_type || 'Document', 80);
      return await notifyStudentsAndParents(db, {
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
    }

    if (moduleKey === 'student_portfolios' && studentId) {
      const cat = safeText(data.category || 'Portfolio', 60);
      return await notifyStudentsAndParents(db, {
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
    }

    if (moduleKey === 'announcements') {
      const aud = String(data.audience || 'whole_school').toLowerCase();
      const preview = safeText(data.body || title, 180);
      if (aud === 'class' && classId) {
        return await notifyClass(db, {
          schoolId,
          classId,
          category: 'notice',
          eventDate: data.start_date || null,
          buildForStudent: () => ({ title: `Notice: ${title}`, body: preview }),
          buildForParent: ({ studentName }) => ({ title: `Class Notice (${studentName}): ${title}`, body: preview })
        });
      }
      return await notifySchoolAudience(db, {
        schoolId,
        audience: aud,
        category: 'notice',
        eventDate: data.start_date || null,
        title: `School Notice: ${title}`,
        body: preview
      });
    }

    if (moduleKey === 'calendar') {
      const aud = String(data.audience || 'whole_school').toLowerCase();
      const evType = safeText(data.event_type || 'Event', 30);
      const when = data.event_date ? ` on ${data.event_date}` : '';
      const desc = `${title} (${evType})${when}.`;
      if (aud === 'class' && classId) {
        return await notifyClass(db, {
          schoolId,
          classId,
          category: 'calendar',
          eventDate: data.event_date || null,
          buildForStudent: () => ({ title: `Calendar: ${title}`, body: desc }),
          buildForParent: ({ studentName }) => ({ title: `Calendar (${studentName}): ${title}`, body: desc })
        });
      }
      return await notifySchoolAudience(db, {
        schoolId,
        audience: aud,
        category: 'calendar',
        eventDate: data.event_date || null,
        title: `School Calendar: ${title}`,
        body: desc
      });
    }

    if (moduleKey === 'holidays') {
      const applies = String(data.applies_to || 'whole_school').toLowerCase();
      const range = data.start_date && data.end_date && data.end_date !== data.start_date
        ? `${data.start_date} to ${data.end_date}`
        : (data.start_date || '');
      return await notifySchoolAudience(db, {
        schoolId,
        audience: applies === 'students' ? 'students' : 'whole_school',
        category: 'holiday',
        eventDate: data.start_date || null,
        title: `School Holiday: ${title}`,
        body: range ? `Holiday scheduled for ${range}.` : `${title} has been added to the holiday calendar.`
      });
    }

    return 0;
  } catch (err) {
    console.error('[ArixSchool Notifications] notifyForModuleRecord failed:', err && err.message ? err.message : 'error');
    return 0;
  }
}

module.exports = {
  PRIVATE_OR_INTERNAL_MODULES,
  STUDENT_PARENT_MODULES,
  shouldNotifyModuleRecord,
  notifyStudentsAndParents,
  notifyClass,
  notifySchoolAudience,
  notifyForModuleRecord,
  safeText
};
