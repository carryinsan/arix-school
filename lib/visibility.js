'use strict';

/**
 * Shared server-side visibility & publication-status enforcement helpers.
 * Never rely on frontend filtering for role/audience or draft-score isolation.
 */

const FAMILY_ROLES = new Set(['student', 'parent']);
const OPERATIONAL_STAFF_ROLES = new Set([
  'librarian', 'accountant', 'transport_manager', 'hr_manager', 'admissions_officer', 'staff'
]);

const STUDENT_ALLOWED_AUDIENCES = new Set(['whole_school', 'school', 'all', 'students', 'student']);
const PARENT_ALLOWED_AUDIENCES = new Set(['whole_school', 'school', 'all', 'parents', 'parent', 'students', 'student']);
const TEACHER_ALLOWED_AUDIENCES = new Set(['whole_school', 'school', 'all', 'teachers', 'teacher', 'staff', 'students', 'student', 'parents', 'parent']);
const STAFF_ALLOWED_AUDIENCES = new Set(['whole_school', 'school', 'all', 'staff']);

/**
 * Strictly determines whether `user` is authorised to view a calendar / announcement / event
 * record from `school_module_records`.
 *
 * Rules:
 * - Principal can view all non-archived records for their school.
 * - Students & Parents:
 *   - NEVER see archived, draft, restricted, staff-only, or teacher-only records,
 *     even if `class_id` happens to be set.
 *   - If `audience === 'class'`, must match one of `familyClassIds`.
 *   - If `row.class_id` is set, must match one of `familyClassIds`.
 *   - If `row.student_id` is set, must match one of `linkedStudentIds`.
 *   - `audience` must be explicitly in the role's allowed set (empty audience defaults
 *     to 'whole_school' ONLY for holidays, or when `restricted` is not truthy and `class_id` is null).
 * - Teachers:
 *   - Can view whole_school/teachers/staff/class (for their assigned classes) and
 *     student/parent events for whole_school or their assigned classes.
 *   - NEVER see principal-only/admin-only/restricted records.
 * - Operational staff:
 *   - Can view whole_school/staff records; never principal-only or class-private student records.
 */
function canRoleViewCalendarRecord(user, row, ctx = {}) {
  if (!user || !row) return false;
  if (row.school_id && user.school_id && row.school_id !== user.school_id) return false;
  if (user.role === 'principal') return true;

  const data = row.data && typeof row.data === 'object' ? row.data : {};
  const rowStatus = String(row.status || '').toLowerCase();
  const dataStatus = String(data.status || '').toLowerCase();

  if (rowStatus === 'archived' || dataStatus === 'archived') return false;
  if (data.restricted === true || rowStatus === 'restricted' || dataStatus === 'restricted') return false;

  const rawAudience = String(data.audience || data.applies_to || data.visibility || '').trim().toLowerCase();
  const familyClassIds = Array.isArray(ctx.familyClassIds) ? ctx.familyClassIds : [];
  const teacherClassIds = Array.isArray(ctx.teacherClassIds) ? ctx.teacherClassIds : [];
  const linkedStudentIds = Array.isArray(ctx.linkedStudentIds) ? ctx.linkedStudentIds : [];

  if (FAMILY_ROLES.has(user.role)) {
    if (rowStatus === 'draft' || dataStatus === 'draft' || dataStatus === 'cancelled') return false;

    // Student-scoped check
    if (row.student_id && !linkedStudentIds.includes(row.student_id)) return false;

    // Explicit restricted/staff audiences are ALWAYS blocked for families, even if class_id is set
    if (['staff', 'teachers', 'teacher', 'admin', 'principal', 'hr', 'internal', 'private'].includes(rawAudience)) {
      return false;
    }

    if (rawAudience === 'class') {
      const targetClassId = row.class_id || data.class_id || null;
      return Boolean(targetClassId && familyClassIds.includes(targetClassId));
    }

    if (row.class_id && !familyClassIds.includes(row.class_id)) {
      return false;
    }

    // Holidays with no explicit audience are school-wide by default
    if (!rawAudience) {
      if (row.module_key === 'holidays') return true;
      // For calendar/events/announcements without explicit audience:
      // allow only if class-scoped to family's class OR no staff-only markers exist
      if (row.class_id) return familyClassIds.includes(row.class_id);
      return row.module_key === 'holidays' || row.module_key === 'events';
    }

    if (user.role === 'parent') {
      return PARENT_ALLOWED_AUDIENCES.has(rawAudience);
    }
    return STUDENT_ALLOWED_AUDIENCES.has(rawAudience);
  }

  if (user.role === 'teacher') {
    if (['admin', 'principal', 'hr', 'internal_admin'].includes(rawAudience)) return false;
    if (rawAudience === 'class') {
      const targetClassId = row.class_id || data.class_id || null;
      return Boolean(targetClassId && teacherClassIds.includes(targetClassId));
    }
    if (row.class_id && !teacherClassIds.includes(row.class_id)) return false;
    if (!rawAudience) return true;
    return TEACHER_ALLOWED_AUDIENCES.has(rawAudience);
  }

  if (OPERATIONAL_STAFF_ROLES.has(user.role)) {
    if (['admin', 'principal', 'teachers', 'teacher', 'class'].includes(rawAudience)) return false;
    if (row.class_id) return false;
    if (!rawAudience) return row.module_key === 'holidays' || row.module_key === 'events' || row.module_key === 'calendar';
    return STAFF_ALLOWED_AUDIENCES.has(rawAudience);
  }

  return false;
}

/**
 * Returns true if an assessment_scores row is published and safe to expose to students/parents.
 * Handles both explicit boolean `is_published` and optional `status` column.
 */
function isPublishedScore(scoreRow) {
  if (!scoreRow || typeof scoreRow !== 'object') return false;
  if (scoreRow.is_published === false) return false;
  const st = String(scoreRow.status || '').trim().toLowerCase();
  if (st === 'draft' || st === 'unpublished' || st === 'hidden' || st === 'archived') return false;
  return true;
}

function filterPublishedScores(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter(isPublishedScore);
}

/**
 * Normalized accessors for assessment & score columns across v1 (`name`/`total_marks`/`obtained_marks`)
 * and v2 (`title`/`max_marks`/`marks_obtained`) shapes.
 */
function assessmentTitleOf(a) {
  return a?.name ?? a?.title ?? 'Assessment';
}

function assessmentMaxMarksOf(a) {
  const v = a?.total_marks ?? a?.max_marks ?? 0;
  return Number(v) || 0;
}

function scoreMarksOf(s) {
  const v = s?.obtained_marks ?? s?.marks_obtained;
  return v === undefined || v === null ? null : Number(v);
}

module.exports = {
  canRoleViewCalendarRecord,
  isPublishedScore,
  filterPublishedScores,
  assessmentTitleOf,
  assessmentMaxMarksOf,
  scoreMarksOf
};
