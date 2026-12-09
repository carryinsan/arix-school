'use strict';
const crypto = require('node:crypto');
const {
  fail, getClient, assertSecrets, json, parseBody, assertPost, assertOrigin,
  clientIp, rateLimit, hashPassword, randomId, randomPassword,
  getSessionUser, getSchoolReadEpoch, bumpSchoolReadEpoch, requireUser, textField, safeSearchToken, validUuid, strictIsoDateTime, audit, sendError
} = require('../lib/security');
const {
  notifyStudentsAndParents,
  notifyRoles,
  notifyForModuleRecord,
  safeText
} = require('../lib/notifications');
const { canRoleViewCalendarRecord } = require('../lib/visibility');
const { LruTtlCache } = require('../lib/scale-engine');
const modulesReadCache = new LruTtlCache({ maxEntries: 1000, defaultTtlMs: 5000 });
const MODULE_WRITE_ACTIONS = new Set(['create', 'update', 'archive', 'restore', 'create_account', 'set_user_email', 'fee_create_invoice', 'fee_bulk_invoice', 'fee_record_payment', 'fee_confirm_payment', 'library_create_book', 'library_issue', 'library_return', 'attendance_period_save']);
const { packModuleData, unpackModuleData, unpackModuleRow, unpackModuleRows, isInternalStorageRow, COLD_BUNDLE_MODULES, readAttendanceMerged, readLibraryLoansMerged, readModuleRecordsMerged } = require('../lib/storage-optimizer');

const MODULE_SCHEMAS = {
  academic_years: { roles: ['principal'], fields: { year_name: S(2, 30, true), start_date: D(), end_date: D(), status: E(['planning', 'active', 'closed']) } },
  terms: { roles: ['principal'], fields: { term_name: S(1, 60, true), academic_year: S(2, 30, true), start_date: D(), end_date: D(), status: E(['planning', 'active', 'closed']) } },
  admissions: { roles: ['principal', 'admissions_officer'], fields: { application_no: S(1, 60), applicant_name: S(1, 120, true), parent_name: S(1, 120), email: EMAIL(), phone: S(1, 32), grade_applying: S(1, 60, true), academic_year: S(2, 30, true), application_date: D(), status: E(['enquiry', 'submitted', 'under_review', 'accepted', 'waitlisted', 'rejected', 'enrolled'], true), documents_url: URL(), notes: S(0, 2000) } },
  admission_campaigns: { roles: ['principal', 'admissions_officer'], fields: { campaign_name: S(1, 120, true), start_date: D(), end_date: D(), channel: S(1, 60), status: E(['draft', 'active', 'paused', 'complete']), notes: S(0, 2000) } },
  timetable: { roles: ['principal', 'teacher', 'student', 'parent', 'staff'], fields: { class_id: UUID(true), subject: S(1, 100, true), teacher: S(1, 120, true), room: S(0, 60), day_of_week: E(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'], true), start_time: T(true), end_time: T(true), academic_year: S(2, 30, true) } },
  homework: { roles: ['principal', 'teacher', 'student', 'parent', 'staff'], fields: { class_id: UUID(true), subject: S(1, 100, true), description: S(0, 5000), due_date: D(), attachment_url: URL(), status: E(['draft', 'published', 'closed', 'archived']) } },
  announcements: { roles: ['principal', 'teacher', 'student', 'parent', 'librarian', 'transport_manager', 'hr_manager', 'staff'], fields: { body: S(1, 8000, true), audience: E(['whole_school', 'teachers', 'students', 'parents', 'staff', 'class'], true), start_date: D(), expiry_date: D(), acknowledgement_required: B() } },
  messages: { roles: ['principal', 'teacher', 'staff', 'hr_manager'], fields: { recipient_id: UUID(), subject: S(1, 180, true), body: S(1, 8000, true), confidential: B() } },
  expenses: { roles: ['principal', 'accountant'], fields: { expense_date: D(true), category: S(1, 100, true), amount: N(true, 0.01, 1000000000), payee: S(1, 160, true), method: E(['cash', 'cheque', 'bank_transfer', 'card', 'other']), reference: S(0, 160), approval_status: E(['pending', 'approved', 'rejected', 'paid']), notes: S(0, 2000) } },
  leave: { roles: ['principal', 'teacher', 'staff', 'hr_manager'], fields: { requester_id: UUID(), leave_type: S(1, 80, true), start_date: D(true), end_date: D(true), reason: S(1, 2000, true), status: E(['submitted', 'approved', 'rejected', 'cancelled']), reviewer_note: S(0, 2000) } },
  staff_hr: { roles: ['principal', 'hr_manager'], fields: { user_id: UUID(), designation: S(1, 120, true), department: S(1, 100, true), employment_type: E(['full_time', 'part_time', 'contract', 'temporary']), join_date: D(), document_url: URL(), document_expiry: D() } },
  transport: { roles: ['principal', 'transport_manager', 'student', 'parent'], fields: { route_name: S(1, 120, true), stop_name: S(1, 120), pickup_time: T(), drop_time: T(), driver_name: S(1, 120), attendant_name: S(1, 120), vehicle_no: S(1, 40), capacity: N(false, 1, 300), student_id: UUID(), location: S(0, 240), gps_provider: S(0, 120), status: E(['active', 'paused', 'retired']) } },
  transport_incidents: { roles: ['principal', 'transport_manager'], fields: { route_name: S(1, 120, true), incident_date: D(true), category: S(1, 80, true), details: S(1, 3000, true), action_taken: S(0, 3000), notified_guardian: B(), status: E(['open', 'investigating', 'resolved']) } },
  syllabus: { roles: ['principal', 'teacher'], fields: { class_id: UUID(true), subject: S(1, 100, true), unit: S(1, 120), completion_percentage: N(false, 0, 100), target_date: D(), notes: S(0, 3000) } },
  question_bank: { roles: ['principal', 'teacher'], fields: { class_id: UUID(), subject: S(1, 100, true), question_type: E(['multiple_choice', 'true_false', 'short_answer', 'long_answer', 'numerical', 'other'], true), question: S(1, 8000, true), answer_key: S(0, 8000), marks: N(true, 0.01, 1000000), difficulty: E(['easy', 'medium', 'hard']), tags: S(0, 500) } },
  report_cards: { roles: ['principal', 'teacher', 'student', 'parent'], fields: { student_id: UUID(true), academic_year: S(2, 30, true), term: S(1, 80, true), grade: S(0, 24), remarks: S(0, 4000), status: E(['draft', 'moderation', 'published', 'withdrawn']) } },
  resources: { roles: ['principal', 'teacher', 'student', 'parent', 'staff'], fields: { subject: S(1, 100), class_id: UUID(), file_url: URL(true), resource_type: E(['worksheet', 'notes', 'video', 'link', 'document', 'other'], true), audience: E(['class', 'school', 'student', 'parent']) } },
  remedial: { roles: ['principal', 'teacher', 'student', 'parent'], fields: { student_id: UUID(true), subject: S(1, 100, true), goals: S(1, 3000, true), plan: S(1, 6000, true), start_date: D(), review_date: D(), status: E(['planned', 'active', 'review', 'completed']) } },
  inventory: { roles: ['principal', 'librarian', 'staff'], fields: { item_code: S(1, 80), category: S(1, 100, true), quantity: N(true, 0, 10000000), min_stock_level: N(false, 0, 10000000), location: S(1, 120, true), condition: E(['new', 'good', 'fair', 'needs_repair', 'retired']), purchase_date: D(), purchase_cost: N(false, 0, 1000000000), supplier: S(0, 180), approval_status: E(['pending', 'approved', 'rejected']), maintenance_notes: S(0, 2000) } },
  visitors: { roles: ['principal', 'staff'], fields: { visitor_name: S(1, 120, true), phone: S(1, 32), purpose: S(1, 1000, true), host_name: S(1, 120), appointment_at: DT(), checkin_at: DT(), checkout_at: DT() } },
  website_content: { roles: ['principal', 'admissions_officer'], fields: { slug: S(1, 120, true), content: S(1, 16000, true), published: B(), page_title: S(1, 180) } },
  certificates: { roles: ['principal', 'admissions_officer', 'student', 'parent'], fields: { student_id: UUID(true), certificate_type: S(1, 100, true), certificate_number: S(1, 100, true), issue_date: D(true), template_key: S(0, 100), status: E(['draft', 'issued', 'revoked']) } },
  events: { roles: ['principal', 'teacher', 'staff'], fields: { category: S(1, 80, true), start_date: D(true), end_date: D(), venue: S(0, 180), description: S(0, 5000), registration_limit: N(false, 0, 100000), status: E(['planned', 'published', 'cancelled', 'completed']) } },
  hostel: { roles: ['principal', 'staff'], fields: { student_id: UUID(true), hostel_name: S(1, 120, true), room_no: S(1, 40, true), bed_no: S(0, 40), allocation_date: D(true), status: E(['allocated', 'waiting', 'released']), guardian_contact: S(0, 80) } },
  canteen: { roles: ['principal', 'accountant', 'staff'], fields: { student_id: UUID(), transaction_type: E(['credit', 'debit', 'refund', 'meal']), amount: N(true, 0.01, 100000000), transaction_date: DT(true), reference: S(0, 160), notes: S(0, 1000) } },
  health_incidents: { roles: ['principal'], fields: { student_id: UUID(true), incident_date: DT(true), category: S(1, 100, true), details: S(1, 6000, true), action_taken: S(0, 6000), notified_guardian: B() } },
  alumni: { roles: ['principal', 'admissions_officer'], fields: { full_name: S(1, 120, true), student_id: UUID(), graduation_year: S(4, 4, true), email: EMAIL(), consent_to_contact: B(), occupation: S(0, 160) } },
  campuses: { roles: ['principal'], fields: { address: S(1, 500), contact_name: S(1, 120), phone: S(1, 32), email: EMAIL(), status: E(['active', 'closed', 'planned']) } },
  documents: { roles: ['principal', 'teacher', 'parent', 'student', 'hr_manager', 'admissions_officer', 'staff'], fields: { document_type: S(1, 100, true), student_id: UUID(), staff_id: UUID(), file_url: URL(true), issue_date: D(), expiry_date: D(), notes: S(0, 1000) } },
  calendar: { roles: ['principal', 'teacher', 'student', 'parent', 'transport_manager', 'hr_manager', 'staff'], fields: { event_date: D(true), event_type: E(['holiday', 'exam', 'meeting', 'event', 'deadline', 'other'], true), start_time: T(), end_time: T(), audience: E(['whole_school', 'teachers', 'students', 'parents', 'staff', 'class']), description: S(0, 3000) } },
  holidays: { roles: ['principal', 'teacher', 'student', 'parent', 'staff'], fields: { start_date: D(true), end_date: D(true), applies_to: E(['whole_school', 'teachers', 'students', 'staff']), notes: S(0, 1500) } },
  student_portfolios: { roles: ['principal', 'teacher', 'student', 'parent'], fields: { student_id: UUID(true), description: S(0, 5000), artifact_url: URL(), category: S(1, 100, true), submitted_at: DT(), reviewed_by: UUID() } },
  library_events: { roles: ['principal', 'librarian'], fields: { category: S(1, 80, true), event_date: D(true), description: S(0, 3000), capacity: N(false, 0, 10000), status: E(['planned', 'open', 'completed', 'cancelled']) } },
  clubs: { roles: ['principal', 'teacher', 'staff'], fields: { category: S(1, 80, true), supervisor: S(1, 120), meeting_schedule: S(0, 500), registration_limit: N(false, 0, 10000), status: E(['active', 'paused', 'closed']) } },
  substitutions: { roles: ['principal', 'teacher', 'student', 'parent'], fields: { class_id: UUID(true), subject: S(1, 100, true), absent_teacher: S(1, 120, true), substitute_teacher: S(1, 120, true), substitution_date: D(true), period_label: S(1, 40, true), notes: S(0, 1000) } },
  homework_submissions: { roles: ['principal', 'teacher', 'student', 'parent'], fields: { homework_id: UUID(true), class_id: UUID(true), student_id: UUID(true), submission_text: S(0, 8000), submission_url: URL(), submitted_at: DT(), marks: N(false, 0, 10000), max_marks: N(false, 0, 10000), feedback: S(0, 4000), review_status: E(['submitted', 'reviewed', 'needs_correction', 'returned']) } },
  parent_requests: { roles: ['principal', 'parent', 'student', 'hr_manager', 'admissions_officer'], fields: { student_id: UUID(true), request_type: E(['absence_notice', 'leave_request', 'contact_correction', 'certificate_request', 'ptm_request'], true), request_date: D(), end_date: D(), details: S(1, 4000, true), requested_value: S(0, 500), approval_status: E(['pending', 'approved', 'rejected']), reviewer_note: S(0, 2000) } },
  student_followups: { roles: ['principal', 'teacher'], fields: { student_id: UUID(true), class_id: UUID(), reason: E(['repeated_absence', 'declining_marks', 'missing_assignments', 'incomplete_assessments', 'other'], true), note: S(1, 4000, true), followup_status: E(['open', 'in_progress', 'resolved']) } },
  fee_templates: { roles: ['principal', 'accountant'], fields: { fee_head: S(1, 100, true), amount: N(true, 0.01, 1000000000), discount_amount: N(false, 0, 1000000000), frequency: E(['one_time', 'monthly', 'quarterly', 'termly', 'annual']), due_day: N(false, 1, 31), class_id: UUID(), academic_year: S(2, 30), notes: S(0, 2000) } },
  library_reservations: { roles: ['principal', 'librarian', 'student', 'parent'], fields: { book_id: UUID(true), book_title: S(1, 200), student_id: UUID(true), reserved_date: D(), reservation_status: E(['waiting', 'ready', 'fulfilled', 'cancelled']), notes: S(0, 1000) } },
  inventory_movements: { roles: ['principal', 'librarian', 'staff'], fields: { item_id: UUID(true), item_name: S(1, 180, true), movement_type: E(['received', 'issued', 'returned', 'damaged', 'adjustment'], true), quantity_delta: N(true, -1000000, 1000000), balance_after: N(false, 0, 10000000), actor_name: S(0, 120), counterparty: S(0, 180), notes: S(0, 2000) } },
  certificate_templates: { roles: ['principal', 'admissions_officer'], fields: { certificate_type: S(1, 100, true), template_key: S(1, 100, true), header_text: S(0, 300), body_template: S(1, 8000, true), signatory_title: S(0, 120), status: E(['active', 'draft', 'archived']) } },
  notification_preferences: { roles: ['principal', 'teacher', 'student', 'parent', 'librarian', 'accountant', 'transport_manager', 'hr_manager', 'admissions_officer', 'staff'], fields: { user_id: UUID(true), important_alerts: B(), routine_updates: B(), digest_frequency: E(['instant', 'daily', 'weekly', 'off']), reminder_frequency: E(['all', 'important_only', 'daily_digest', 'off']) } },
  attendance_corrections: { roles: ['principal', 'teacher'], fields: { class_id: UUID(true), student_id: UUID(true), attendance_date: D(true), old_status: S(0, 20), new_status: E(['present', 'absent', 'late', 'excused'], true), reason: S(3, 500, true), corrected_by_name: S(0, 120) } }
};

function S(min = 0, max = 160, required = false) { return { type: 'string', max, min, required }; }
function D(required = false) { return { type: 'date', required }; }
function T(required = false) { return { type: 'time', required }; }
function DT(required = false) { return { type: 'datetime', required }; }
function N(required = false, min = 0, max = 1000000000) { return { type: 'number', required, min, max }; }
function B(required = false) { return { type: 'boolean', required }; }
function UUID(required = false) { return { type: 'uuid', required }; }
function EMAIL(required = false) { return { type: 'email', required, max: 254 }; }
function URL(required = false) { return { type: 'url', required, max: 2048 }; }
function E(values, required = false) { return { type: 'enum', values, required, max: 100 }; }

const PAGEABLE = new Set(Object.keys(MODULE_SCHEMAS));
const WRITE_ROLES = {
  academic_years: ['principal'], terms: ['principal'], admissions: ['principal', 'admissions_officer'], admission_campaigns: ['principal', 'admissions_officer'],
  timetable: ['principal', 'teacher'], homework: ['principal', 'teacher'], announcements: ['principal', 'teacher', 'staff', 'librarian', 'transport_manager', 'hr_manager'],
  messages: ['principal', 'teacher', 'staff', 'hr_manager'], expenses: ['principal', 'accountant'], leave: ['principal', 'teacher', 'staff', 'hr_manager'], staff_hr: ['principal', 'hr_manager'],
  transport: ['principal', 'transport_manager'], transport_incidents: ['principal', 'transport_manager'], syllabus: ['principal', 'teacher'], question_bank: ['principal', 'teacher'],
  report_cards: ['principal', 'teacher'], resources: ['principal', 'teacher'], remedial: ['principal', 'teacher'], inventory: ['principal', 'librarian', 'staff'], visitors: ['principal', 'staff'],
  website_content: ['principal', 'admissions_officer'], certificates: ['principal', 'admissions_officer'], events: ['principal', 'teacher', 'staff'], hostel: ['principal', 'staff'],
  canteen: ['principal', 'accountant', 'staff'], health_incidents: ['principal'], alumni: ['principal', 'admissions_officer'], campuses: ['principal'], documents: ['principal', 'teacher', 'hr_manager', 'admissions_officer', 'staff'],
  calendar: ['principal', 'teacher', 'staff', 'hr_manager', 'transport_manager'], holidays: ['principal'], student_portfolios: ['principal', 'teacher', 'student'], library_events: ['principal', 'librarian'], clubs: ['principal', 'teacher', 'staff'], substitutions: ['principal', 'teacher'],
  homework_submissions: ['principal', 'teacher', 'student'],
  parent_requests: ['principal', 'parent', 'hr_manager', 'admissions_officer'],
  student_followups: ['principal', 'teacher'],
  fee_templates: ['principal', 'accountant'],
  library_reservations: ['principal', 'librarian', 'student', 'parent'],
  inventory_movements: ['principal', 'librarian', 'staff'],
  certificate_templates: ['principal', 'admissions_officer'],
  notification_preferences: ['principal', 'teacher', 'student', 'parent', 'librarian', 'accountant', 'transport_manager', 'hr_manager', 'admissions_officer', 'staff'],
  attendance_corrections: ['principal', 'teacher']
};
const ROLE_MODULES = {
  principal: Object.keys(MODULE_SCHEMAS).concat(['fees', 'library', 'attendance_periods']),
  teacher: ['academic_years', 'terms', 'timetable', 'homework', 'homework_submissions', 'student_followups', 'attendance_corrections', 'announcements', 'messages', 'leave', 'syllabus', 'question_bank', 'report_cards', 'resources', 'remedial', 'calendar', 'holidays', 'student_portfolios', 'substitutions', 'attendance_periods', 'notification_preferences'],
  student: ['timetable', 'homework', 'homework_submissions', 'announcements', 'calendar', 'holidays', 'resources', 'report_cards', 'remedial', 'student_portfolios', 'transport', 'certificates', 'documents', 'substitutions', 'fees', 'library', 'library_reservations', 'parent_requests', 'notification_preferences'],
  parent: ['timetable', 'homework', 'homework_submissions', 'parent_requests', 'announcements', 'calendar', 'holidays', 'resources', 'report_cards', 'remedial', 'documents', 'certificates', 'substitutions', 'transport', 'fees', 'library', 'library_reservations', 'notification_preferences'],
  librarian: ['announcements', 'inventory', 'inventory_movements', 'library_events', 'library', 'library_reservations', 'notification_preferences'],
  accountant: ['expenses', 'fees', 'fee_templates', 'canteen', 'notification_preferences'],
  transport_manager: ['transport', 'transport_incidents', 'announcements', 'calendar', 'notification_preferences'],
  hr_manager: ['staff_hr', 'leave', 'documents', 'announcements', 'calendar', 'parent_requests', 'notification_preferences'],
  admissions_officer: ['admissions', 'admission_campaigns', 'website_content', 'certificates', 'certificate_templates', 'documents', 'alumni', 'parent_requests', 'notification_preferences'],
  staff: ['announcements', 'leave', 'documents', 'calendar', 'visitors', 'events', 'inventory', 'inventory_movements', 'canteen', 'timetable', 'homework', 'notification_preferences']
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateValue(name, value, rule) {
  if (value === undefined || value === null || value === '') { if (rule.required) fail(400, `${name.replaceAll('_', ' ')} is required.`); return null; }
  if (rule.type === 'string') {
    if (typeof value !== 'string') fail(400, `${name.replaceAll('_', ' ')} must be text.`);
    const v = value.trim();
    if (v.length < (rule.min || 0) || v.length > rule.max || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v)) {
      fail(400, `${name.replaceAll('_', ' ')} has an invalid length or characters.`);
    }
    return v;
  }
  if (rule.type === 'email') {
    const v = textField(value, name, 5, rule.max || 254);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) fail(400, `${name.replaceAll('_', ' ')} must be a valid email.`);
    return v.toLowerCase();
  }
  if (rule.type === 'url') {
    const v = textField(value, name, 8, rule.max || 2048);
    let u; try { u = new globalThis.URL(v); } catch { fail(400, `${name.replaceAll('_', ' ')} must be a valid URL.`); }
    if (!['https:', 'http:'].includes(u.protocol)) fail(400, `${name.replaceAll('_', ' ')} must use HTTP or HTTPS.`);
    return v;
  }
  if (rule.type === 'enum') {
    const v = textField(value, name, 1, rule.max || 100);
    if (!rule.values.includes(v)) fail(400, `${name.replaceAll('_', ' ')} has an unsupported value.`);
    return v;
  }
  if (rule.type === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n) || n < rule.min || n > rule.max) fail(400, `${name.replaceAll('_', ' ')} must be between ${rule.min} and ${rule.max}.`);
    return n;
  }
  if (rule.type === 'boolean') { if (typeof value !== 'boolean') fail(400, `${name.replaceAll('_', ' ')} must be true or false.`); return value; }
  if (rule.type === 'uuid') { if (!validUuid(value)) fail(400, `${name.replaceAll('_', ' ')} is not a valid record ID.`); return value; }
  if (rule.type === 'date') {
    const v = textField(value, name, 10, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) fail(400, `${name.replaceAll('_', ' ')} must be a real date.`);
    return v;
  }
  if (rule.type === 'time') {
    const v = textField(value, name, 5, 5);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) fail(400, `${name.replaceAll('_', ' ')} must use HH:MM.`);
    return v;
  }
  if (rule.type === 'datetime') {
    const v = textField(value, name, 16, 40);
    if (!Number.isFinite(Date.parse(v))) fail(400, `${name.replaceAll('_', ' ')} must be a valid date/time.`);
    return new Date(v).toISOString();
  }
  return null;
}

function validatePayload(moduleKey, raw, existing = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(400, 'Record fields must be a JSON object.');
  const rules = MODULE_SCHEMAS[moduleKey]?.fields;
  if (!rules) fail(400, 'This module is not supported.');
  for (const k of Object.keys(raw)) if (!Object.hasOwn(rules, k)) fail(400, `Unsupported field: ${k}.`);
  const data = {};
  for (const [k, r] of Object.entries(rules)) {
    const value = raw[k] !== undefined ? raw[k] : existing[k];
    const missing = value === undefined || value === null || value === '';
    data[k] = validateValue(k, value, { ...r, required: Boolean(r.required && missing) });
  }
  for (const [k, v] of Object.entries(data)) if (v === null) delete data[k];
  if (data.start_date && data.end_date && data.end_date < data.start_date) fail(400, 'End date must not be before start date.');
  if (data.start_time && data.end_time && data.end_time <= data.start_time) fail(400, 'End time must be later than start time.');
  return data;
}

function ensureModuleAccess(user, moduleKey, write = false) {
  if (!PAGEABLE.has(moduleKey)) fail(400, 'Unsupported module.');
  if (!(ROLE_MODULES[user.role] || []).includes(moduleKey)) fail(403, 'This workspace is not available to your account.');
  if (write && !(WRITE_ROLES[moduleKey] || []).includes(user.role)) fail(403, 'You do not have permission to change records in this module.');
  if (moduleKey === 'health_incidents' && user.role !== 'principal') fail(403, 'Health and incident records are restricted to the principal.');
}

async function qRows(q, label) {
  const { data, error } = await q;
  if (error) { console.error(`[ArixSchool modules] ${label}:`, error.code || error.message); throw new Error(`${label} failed`); }
  return data || [];
}
async function qRowsInChunks(buildQuery, rawIds, label, chunkSize = 80) {
  const ids = [...new Set((rawIds || []).filter(Boolean))];
  if (!ids.length) return [];
  if (ids.length <= chunkSize) return qRows(buildQuery(ids), label);
  const batches = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    batches.push(qRows(buildQuery(ids.slice(i, i + chunkSize)), label));
  }
  return (await Promise.all(batches)).flat();
}
async function qOne(q, label) {
  const { data, error } = await q;
  if (error) { console.error(`[ArixSchool modules] ${label}:`, error.code || error.message); throw new Error(`${label} failed`); }
  return data;
}

async function linkedStudentIds(db, user) {
  if (user.role === 'student') return [user.id];
  if (user.role !== 'parent') return [];
  const rows = await qRows(db.from('parent_student_links').select('student_id').eq('school_id', user.school_id).eq('parent_id', user.id).limit(50), 'linked children');
  return rows.map(x => x.student_id);
}
async function linkedClassIds(db, user, studentIds) {
  const ids = studentIds || await linkedStudentIds(db, user);
  if (!ids.length) return [];
  const rows = await qRows(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).in('user_id', ids).limit(50), 'linked child classes');
  return [...new Set(rows.map(x => x.class_id))];
}
async function classesForUser(db, user) {
  if (user.role === 'principal') return (await qRows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).order('name').limit(1000), 'classes')).map(x => x.id);
  if (user.role === 'student') {
    const p = await qOne(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', user.id).maybeSingle(), 'student class');
    return p ? [p.class_id] : [];
  }
  if (user.role === 'teacher') {
    const [a, s] = await Promise.all([
      qRows(db.from('teacher_class_assignments').select('class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher classes'),
      qRows(db.from('school_subjects').select('class_id').eq('school_id', user.school_id).eq('teacher_id', user.id).limit(1000), 'teacher subjects')
    ]);
    return [...new Set([...a, ...s].map(x => x.class_id))];
  }
  return [];
}

/**
 * Strip internal/staff-only fields from a module row before returning to student/parent roles.
 */
function sanitizeRowForFamily(row) {
  if (!row || typeof row !== 'object') return row;
  const cleanData = { ...(row.data || {}) };
  if (row.module_key === 'documents') delete cleanData.notes;
  if (row.module_key === 'substitutions') delete cleanData.notes;
  return {
    id: row.id,
    module_key: row.module_key,
    title: row.title,
    data: cleanData,
    status: row.status,
    student_id: row.student_id,
    class_id: row.class_id,
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

async function assertModuleRowScope(db, user, row, write = false) {
  if (user.role === 'principal') return;
  if (row.module_key === 'notification_preferences') {
    if (row.created_by !== user.id && row.data?.user_id !== user.id) {
      fail(403, 'You may only access your own notification preferences.');
    }
    return;
  }
  if (user.role === 'student' || user.role === 'parent') {
    if (write && user.role === 'parent' && !['parent_requests', 'library_reservations', 'notification_preferences'].includes(row.module_key)) fail(403, 'Family accounts are read-only for school records.');
    if (write && user.role === 'student' && !['student_portfolios', 'homework_submissions', 'library_reservations', 'notification_preferences'].includes(row.module_key)) fail(403, 'Students cannot modify this record.');
    if (row.status === 'archived') fail(403, 'Archived records are not visible to student or family accounts.');
    const dataStatus = String(row.data?.status || '').toLowerCase();
    // Strict visibility filtering: never leak drafts, moderation, or withdrawn records
    if (row.module_key === 'report_cards' && dataStatus !== 'published' && row.status !== 'published') {
      fail(403, 'Unpublished report cards are not visible.');
    }
    if (row.module_key === 'homework' && (dataStatus === 'draft' || dataStatus === 'archived' || row.status === 'draft')) {
      fail(403, 'Draft homework is not visible.');
    }
    if (row.module_key === 'certificates' && dataStatus !== 'issued' && row.status !== 'issued') {
      fail(403, 'Unissued certificates are not visible.');
    }
    const ids = await linkedStudentIds(db, user);
    const classIds = await linkedClassIds(db, user, ids);
    if (['calendar', 'announcements', 'holidays', 'events'].includes(row.module_key)) {
      if (!canRoleViewCalendarRecord(user, row, { familyClassIds: classIds, linkedStudentIds: ids })) {
        fail(403, 'This record is not available to your account.');
      }
      return;
    }
    if (row.student_id && !ids.includes(row.student_id)) fail(403, 'This record is not linked to your family account.');
    if (row.class_id && !classIds.includes(row.class_id)) fail(403, 'This record is outside your linked classes.');
    if (!row.student_id && !row.class_id) {
      const audience = String(row.data?.audience || row.data?.applies_to || '').toLowerCase();
      const publicModule = ['announcements', 'calendar', 'holidays', 'resources'].includes(row.module_key);
      const validAudience = !audience || audience === 'whole_school' || audience === 'school'
        || (user.role === 'parent' ? ['parents', 'parent', 'students', 'student'].includes(audience) : ['students', 'student'].includes(audience));
      if (!publicModule || !validAudience) fail(403, 'This record is not available to your account.');
    }
    return;
  }
  if (row.module_key === 'messages' && user.role !== 'principal' && row.created_by !== user.id && row.data?.recipient_id !== user.id) {
    fail(403, 'This message is not addressed to your account.');
  }
  if (user.role === 'teacher') {
    const ids = await classesForUser(db, user);
    if (['calendar', 'announcements', 'holidays', 'events'].includes(row.module_key) && !write) {
      if (!canRoleViewCalendarRecord(user, row, { teacherClassIds: ids })) {
        fail(403, 'This calendar record is not available to your role.');
      }
      return;
    }
    if (row.class_id && !ids.includes(row.class_id)) fail(403, 'This record is outside your allocated classes.');
    if (row.student_id) {
      const p = await qOne(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', row.student_id).maybeSingle(), 'student scope');
      if (!p || !ids.includes(p.class_id)) fail(403, 'This student is outside your allocated classes.');
    }
    if (row.module_key === 'messages' && row.created_by !== user.id && row.data?.recipient_id !== user.id) {
      fail(403, 'You can only open messages you sent or received.');
    }
    return;
  }
  if (['calendar', 'announcements', 'holidays', 'events'].includes(row.module_key) && !write) {
    if (!canRoleViewCalendarRecord(user, row, {})) {
      fail(403, 'This calendar record is not available to your role.');
    }
  }
  if (write && !((WRITE_ROLES[row.module_key] || []).includes(user.role))) fail(403, 'You cannot edit this record.');
}

function cursorEncode(row) { return Buffer.from(`${row.created_at}|${row.id}`, 'utf8').toString('base64url'); }
function cursorDecode(cursor) {
  if (!cursor || typeof cursor !== 'string' || cursor.length > 200) return null;
  try {
    const parts = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    if (parts.length !== 2) return null;
    const createdAt = strictIsoDateTime(parts[0]);
    const id = parts[1];
    if (!createdAt || !UUID_RE.test(id)) return null;
    return { createdAt, id };
  } catch { return null; }
}

async function listModuleRecords(db, user, body) {
  const moduleKey = textField(body.module, 'Module', 2, 64);
  ensureModuleAccess(user, moduleKey, false);
  const limit = Math.min(100, Math.max(1, Number.parseInt(body.limit, 10) || 30));
  let q = db.from('school_module_records')
    .select('id,school_id,module_key,title,data,status,student_id,class_id,created_by,updated_by,version,created_at,updated_at')
    .eq('school_id', user.school_id)
    .eq('module_key', moduleKey)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit + 1);
  if (body.status) q = q.eq('status', textField(body.status, 'Status', 1, 40));
  if (body.search) {
    const s = textField(body.search, 'Search', 1, 80);
    q = q.ilike('title', `%${s.replace(/[%_]/g, '\\$&')}%`);
  }
  const cur = cursorDecode(body.cursor);
  if (body.cursor && !cur) fail(400, 'The page cursor is invalid; refresh the list.');
  if (cur) q = q.or(`created_at.lt.${cur.createdAt},and(created_at.eq.${cur.createdAt},id.lt.${cur.id})`);

  if (user.role === 'student' || user.role === 'parent') {
    const ids = await linkedStudentIds(db, user);
    const classIds = await linkedClassIds(db, user, ids);
    const branches = [];
    if (ids.length) branches.push(`student_id.in.(${ids.join(',')})`);
    if (classIds.length) branches.push(`class_id.in.(${classIds.join(',')})`);
    if (['announcements', 'calendar', 'holidays', 'resources'].includes(moduleKey)) {
      const audiences = user.role === 'parent' ? 'whole_school,parents,students,school,parent,student' : 'whole_school,students,school,student';
      branches.push(`and(student_id.is.null,class_id.is.null,data->>audience.in.(${audiences}))`);
      if (moduleKey === 'holidays') branches.push('and(student_id.is.null,class_id.is.null)');
    }
    if (!branches.length) return { records: [], nextCursor: null };
    q = q.or(branches.join(','));
  } else if (user.role === 'teacher') {
    const classIds = await classesForUser(db, user);
    if (moduleKey === 'messages') q = q.or(`created_by.eq.${user.id},data->>recipient_id.eq.${user.id}`);
    else if (['timetable', 'homework', 'syllabus', 'question_bank', 'resources', 'substitutions'].includes(moduleKey)) {
      if (!classIds.length) return { records: [], nextCursor: null };
      q = q.in('class_id', classIds);
    }
  }

  const rawRows = await qRows(q, 'module records');
  let rows = unpackModuleRows(rawRows.filter(r => !isInternalStorageRow(r)));
  if (COLD_BUNDLE_MODULES.has(moduleKey) && !cur && rows.length <= limit) {
    rows = await readModuleRecordsMerged(db, user.school_id, moduleKey, rows, {
      status: body.status ? String(body.status) : null,
      search: body.search ? String(body.search) : null,
      limit: limit + 1
    });
  }
  // Fail closed for modules whose rows do not carry the access link required by family/student roles.
  const visible = [];
  for (const row of rows) {
    try {
      await assertModuleRowScope(db, user, row, false);
      visible.push(user.role === 'student' || user.role === 'parent' ? sanitizeRowForFamily(row) : row);
    } catch (e) { if (e?.status !== 403) throw e; }
  }
  const hasMore = visible.length > limit;
  const records = visible.slice(0, limit);
  return { records, nextCursor: hasMore ? cursorEncode(records[records.length - 1]) : null };
}

async function validateRefs(db, user, moduleKey, data) {
  if (data.student_id) {
    const student = await qOne(db.from('school_users').select('id,role,active').eq('id', data.student_id).eq('school_id', user.school_id).maybeSingle(), 'student reference');
    if (!student || student.role !== 'student' || !student.active) fail(400, 'Choose an active student in this school.');
  }
  if (data.class_id) {
    const cls = await qOne(db.from('school_classes').select('id').eq('id', data.class_id).eq('school_id', user.school_id).maybeSingle(), 'class reference');
    if (!cls) fail(400, 'Choose a class in this school.');
  }
  if (user.role === 'teacher' && data.class_id) {
    const ids = await classesForUser(db, user);
    if (!ids.includes(data.class_id)) fail(403, 'This class is not allocated to your account.');
  }
  if (user.role === 'teacher' && data.student_id) {
    const profile = await qOne(db.from('student_profiles').select('class_id').eq('school_id', user.school_id).eq('user_id', data.student_id).maybeSingle(), 'student class for write permission');
    const ids = await classesForUser(db, user);
    if (!profile || !ids.includes(profile.class_id)) fail(403, 'This student is outside your allocated classes.');
  }
  if (user.role === 'student' && data.student_id && data.student_id !== user.id) fail(403, 'Students may only work with their own records.');
  if (moduleKey === 'health_incidents' && user.role !== 'principal') fail(403, 'Health and incident records are restricted to the principal.');
}

async function createModuleRecord(db, user, body) {
  const moduleKey = textField(body.module, 'Module', 2, 64);
  ensureModuleAccess(user, moduleKey, true);
  const title = textField(body.title, 'Record title', 1, 180);
  const data = validatePayload(moduleKey, body.data || {});
  if (moduleKey === 'leave' && user.role !== 'principal') {
    if (data.requester_id && data.requester_id !== user.id) fail(403, 'You may only submit a leave request for your own account.');
    data.requester_id = user.id;
  }
  await validateRefs(db, user, moduleKey, data);
  if (moduleKey === 'student_portfolios' && user.role === 'student' && data.student_id !== user.id) {
    fail(403, 'Students may only submit work to their own portfolio.');
  }
  if (moduleKey === 'homework_submissions' && user.role === 'student') {
    if (data.student_id !== user.id) fail(403, 'Students may only submit their own homework.');
    delete data.marks;
    delete data.feedback;
    data.review_status = 'submitted';
    if (!data.submitted_at) data.submitted_at = new Date().toISOString();
  }
  if (moduleKey === 'parent_requests' && user.role === 'parent') {
    const linked = await linkedStudentIds(db, user);
    if (!linked.includes(data.student_id)) fail(403, 'You may only submit requests for your linked children.');
    data.approval_status = 'pending';
    delete data.reviewer_note;
  }
  if (moduleKey === 'library_reservations' && (user.role === 'student' || user.role === 'parent')) {
    const linked = await linkedStudentIds(db, user);
    if (!linked.includes(data.student_id)) fail(403, 'You may only reserve books for your linked student account.');
    data.reservation_status = 'waiting';
  }
  if (moduleKey === 'notification_preferences') {
    data.user_id = user.id;
  }
  if (moduleKey === 'certificates' && data.certificate_number) {
    let existingCert = [];
    try {
      const { data: cData } = await db.from('school_module_records').select('id,data')
        .eq('school_id', user.school_id).eq('module_key', 'certificates').neq('status', 'archived').limit(2000);
      if (Array.isArray(cData)) existingCert = cData;
    } catch {}
    const targetNo = String(data.certificate_number).trim().toLowerCase();
    if (existingCert.some(c => String(unpackModuleData(c.data)?.certificate_number || '').trim().toLowerCase() === targetNo)) {
      fail(409, `Certificate number "${data.certificate_number}" has already been issued. Generate a new number and try again.`);
    }
  }
  const packedData = packModuleData(moduleKey, data);
  const requestedStatus = body.status ? textField(body.status, 'Status', 1, 40) : 'active';
  const insertPayload = {
    school_id: user.school_id,
    module_key: moduleKey,
    title,
    data: packedData,
    status: requestedStatus,
    student_id: data.student_id || null,
    class_id: data.class_id || null,
    created_by: user.id,
    updated_by: user.id
  };
  const selectCols = 'id,school_id,module_key,title,data,status,student_id,class_id,created_by,updated_by,version,created_at,updated_at';
  let { data: rawRow, error } = await db.from('school_module_records').insert(insertPayload).select(selectCols).single();
  // Failsafe: if DB has a strict CHECK constraint on status (e.g. rejecting 'issued'), retry with 'active' while preserving data.status
  if (error && requestedStatus !== 'active' && (String(error.code) === '23514' || String(error.message || '').toLowerCase().includes('check constraint'))) {
    const retry = await db.from('school_module_records').insert({ ...insertPayload, status: 'active' }).select(selectCols).single();
    rawRow = retry.data;
    error = retry.error;
  }
  if (error) {
    if (error.code === '23505') fail(409, 'A conflicting record already exists. Refresh and retry.');
    console.error('[ArixSchool modules] createModuleRecord error:', error.code || error.message);
    throw new Error('module record creation failed');
  }
  const row = unpackModuleRow(rawRow);
  await audit(db, user, 'module_record_created', moduleKey, row.id, { version: row.version }).catch(() => {});
  // Dispatch privacy-filtered student & parent notifications when applicable
  await notifyForModuleRecord(db, user.school_id, moduleKey, row, false, user).catch(() => {});
  return row;
}

function sameModuleValue(a, b) {
  return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
}
function mergeModuleEdit(base, current, submitted, label) {
  if (submitted === undefined) return current;
  if (sameModuleValue(submitted, base)) return current;
  if (!sameModuleValue(current, base) && !sameModuleValue(current, submitted)) {
    fail(409, `This record's ${label} was changed by someone else. Refresh and resolve that field before saving.`);
  }
  return submitted;
}

async function updateModuleRecord(db, user, body) {
  const id = textField(body.id, 'Record ID', 36, 36);
  if (!validUuid(id)) fail(400, 'Record ID is invalid.');
  let row = unpackModuleRow(await qOne(db.from('school_module_records').select('*').eq('id', id).eq('school_id', user.school_id).maybeSingle(), 'module record'));
  if (!row || isInternalStorageRow(row)) fail(404, 'Record not found.');
  ensureModuleAccess(user, row.module_key, true);
  await assertModuleRowScope(db, user, row, true);

  const expected = Number(body.version);
  if (!Number.isInteger(expected) || expected < 1 || expected > row.version) fail(409, 'This record version is no longer available. Refresh before saving.');
  let base = row;
  if (expected !== row.version) {
    base = unpackModuleRow(await qOne(db.from('school_module_record_revisions')
      .select('record_id,school_id,version,title,data,status,student_id,class_id,updated_at')
      .eq('record_id', id).eq('school_id', user.school_id).eq('version', expected).maybeSingle(),
      'module record revision'));
    if (!base) fail(409, 'This version is too old to merge safely. Refresh before saving.');
  }

  const submittedData = body.data === undefined ? {} : body.data;
  if (!submittedData || typeof submittedData !== 'object' || Array.isArray(submittedData)) fail(400, 'Record fields must be a JSON object.');
  const submittedTitle = body.title === undefined ? undefined : textField(body.title, 'Record title', 1, 180);
  const submittedStatus = body.status === undefined ? undefined : textField(body.status, 'Status', 1, 40);

  for (let attempt = 0; attempt < 3; attempt++) {
    ensureModuleAccess(user, row.module_key, true);
    await assertModuleRowScope(db, user, row, true);

    const mergedData = { ...(row.data || {}) };
    const baseData = base.data || {};
    for (const [key, value] of Object.entries(submittedData)) {
      if (sameModuleValue(value, baseData[key])) continue;
      const latestValue = mergedData[key];
      if (!sameModuleValue(latestValue, baseData[key]) && !sameModuleValue(latestValue, value)) {
        fail(409, `This record's ${key.replaceAll('_', ' ')} field was changed by someone else. Refresh and resolve that field before saving.`);
      }
      mergedData[key] = value;
    }

    const mergedTitle = mergeModuleEdit(base.title, row.title, submittedTitle, 'title');
    const mergedStatus = mergeModuleEdit(base.status, row.status, submittedStatus, 'status');
    const title = textField(mergedTitle, 'Record title', 1, 180);
    const status = textField(mergedStatus, 'Status', 1, 40);
    const data = validatePayload(row.module_key, mergedData, row.data);
    if (row.module_key === 'leave' && user.role !== 'principal' && data.requester_id !== user.id) fail(403, 'You may only edit your own leave request.');
    if (row.module_key === 'student_portfolios' && user.role === 'student' && data.student_id !== user.id) fail(403, 'Students may only edit their own portfolio.');
    await validateRefs(db, user, row.module_key, data);

    const packedUpdateData = packModuleData(row.module_key, data);
    const { data: rawUpdated, error } = await db.from('school_module_records').update({
      title, data: packedUpdateData, status, student_id: data.student_id || null, class_id: data.class_id || null,
      updated_by: user.id, updated_at: new Date().toISOString(), version: row.version + 1
    }).eq('id', id).eq('school_id', user.school_id).eq('version', row.version)
      .select('id,school_id,module_key,title,data,status,student_id,class_id,created_by,updated_by,version,created_at,updated_at').maybeSingle();
    if (error) throw new Error('module record update failed');
    if (rawUpdated) {
      const updated = unpackModuleRow(rawUpdated);
      await audit(db, user, 'module_record_updated', row.module_key, id, { version: updated.version, mergedFromVersion: expected, mergeAttempt: attempt + 1 });
      await notifyForModuleRecord(db, user.school_id, row.module_key, updated, true, user);
      return updated;
    }

    row = unpackModuleRow(await qOne(db.from('school_module_records').select('*').eq('id', id).eq('school_id', user.school_id).maybeSingle(), 'module record retry'));
    if (!row) fail(404, 'Record was deleted before it could be saved.');
  }
  fail(409, 'This record is being updated by other users. Refresh and retry the save.');
}

async function archiveModuleRecord(db, user, body) {
  const id = textField(body.id, 'Record ID', 36, 36);
  if (!validUuid(id)) fail(400, 'Record ID is invalid.');
  const row = await qOne(db.from('school_module_records').select('*').eq('id', id).eq('school_id', user.school_id).maybeSingle(), 'module record');
  if (!row) fail(404, 'Record not found.');
  ensureModuleAccess(user, row.module_key, true);
  await assertModuleRowScope(db, user, row, true);
  const expected = Number(body.version);
  if (!Number.isInteger(expected) || expected < 1 || expected > row.version) fail(409, 'This record version is no longer available. Refresh before archiving.');
  if (expected < row.version) {
    const base = await qOne(db.from('school_module_record_revisions').select('version')
      .eq('record_id', id).eq('school_id', user.school_id).eq('version', expected).maybeSingle(), 'module record revision');
    if (!base) fail(409, 'This version is too old to archive safely. Refresh before archiving.');
  }
  if (row.status === 'archived') return { ok: true, version: row.version };
  const { data, error } = await db.from('school_module_records').update({ status: 'archived', updated_by: user.id, updated_at: new Date().toISOString(), version: row.version + 1 })
    .eq('id', id).eq('school_id', user.school_id).eq('version', row.version).select('id,version').maybeSingle();
  if (error) throw new Error('module record archive failed');
  if (!data) fail(409, 'This record was updated at the same time as your archive request. Refresh and retry.');
  await audit(db, user, 'module_record_archived', row.module_key, id, { version: data.version, requestedFromVersion: expected });
  return { ok: true, version: data.version };
}

async function restoreModuleRecord(db, user, body) {
  const id = textField(body.id, 'Record ID', 36, 36);
  if (!validUuid(id)) fail(400, 'Record ID is invalid.');
  const row = await qOne(db.from('school_module_records').select('*').eq('id', id).eq('school_id', user.school_id).maybeSingle(), 'module record restore');
  if (!row) fail(404, 'Record not found.');
  ensureModuleAccess(user, row.module_key, true);
  await assertModuleRowScope(db, user, row, true);
  if (row.status !== 'archived') return { ok: true, version: row.version, status: row.status };
  const targetStatus = body.status ? textField(body.status, 'Status', 1, 40) : 'active';
  const { data, error } = await db.from('school_module_records').update({
    status: targetStatus, updated_by: user.id, updated_at: new Date().toISOString(), version: row.version + 1
  }).eq('id', id).eq('school_id', user.school_id).eq('version', row.version).select('id,version,status').maybeSingle();
  if (error) throw new Error('module record restore failed');
  if (!data) fail(409, 'This record changed while restoring. Refresh and retry.');
  await audit(db, user, 'module_record_restored', row.module_key, id, { version: data.version, status: targetStatus });
  return { ok: true, version: data.version, status: data.status };
}

async function listRecordRevisions(db, user, body) {
  const id = textField(body.id, 'Record ID', 36, 36);
  if (!validUuid(id)) fail(400, 'Record ID is invalid.');
  const row = await qOne(db.from('school_module_records').select('*').eq('id', id).eq('school_id', user.school_id).maybeSingle(), 'module record revisions');
  if (!row) fail(404, 'Record not found.');
  ensureModuleAccess(user, row.module_key, false);
  await assertModuleRowScope(db, user, row, false);
  const revs = unpackModuleRows(await qRows(
    db.from('school_module_record_revisions').select('id,version,title,status,data,changed_by,created_at')
      .eq('school_id', user.school_id).eq('record_id', id).order('version', { ascending: false }).limit(50),
    'record revisions'
  ));
  return { ok: true, current: { id: row.id, version: row.version, title: row.title, status: row.status, updated_at: row.updated_at }, revisions: revs };
}

async function feeBulkCreateInvoice(db, user, body) {
  requireUser(user, ['principal', 'accountant']);
  await rateLimit(`fees:bulk:${user.id}`, 20, 3600);
  const classId = textField(body.classId, 'Class ID', 36, 36);
  if (!validUuid(classId)) fail(400, 'Choose a valid class.');
  const cls = await qOne(db.from('school_classes').select('id,name,section').eq('id', classId).eq('school_id', user.school_id).maybeSingle(), 'bulk invoice class');
  if (!cls) fail(404, 'Class not found.');
  const feeHead = textField(body.feeHead, 'Fee category', 1, 100);
  const academicYear = textField(body.academicYear, 'Academic year', 2, 30);
  const amount = Number(body.amount);
  const discount = body.discount === undefined || body.discount === '' ? 0 : Number(body.discount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000000) fail(400, 'Invoice amount must be greater than zero.');
  if (!Number.isFinite(discount) || discount < 0 || discount > amount) fail(400, 'Discount must be between zero and the gross fee.');
  const dueDate = textField(body.dueDate, 'Due date', 10, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || new Date(`${dueDate}T00:00:00Z`).toISOString().slice(0, 10) !== dueDate) fail(400, 'Due date is invalid.');
  const notes = body.notes ? textField(body.notes, 'Notes', 0, 2000) : '';
  const profiles = await qRows(db.from('student_profiles').select('user_id').eq('school_id', user.school_id).eq('class_id', classId).limit(300), 'class students');
  const ids = profiles.map(p => p.user_id);
  if (!ids.length) fail(400, 'This class has no enrolled students yet.');
  const activeStudents = await qRows(db.from('school_users').select('id').eq('school_id', user.school_id).eq('role', 'student').eq('active', true).in('id', ids).limit(300), 'active class students');
  const activeIds = activeStudents.map(s => s.id);
  if (!activeIds.length) fail(400, 'This class has no active student accounts.');
  const rows = activeIds.map(studentId => ({
    school_id: user.school_id,
    student_id: studentId,
    invoice_no: randomId('ARX-FEE-', 6),
    academic_year: academicYear,
    fee_head: feeHead,
    amount: Math.round(amount * 100) / 100,
    discount_amount: Math.round(discount * 100) / 100,
    due_date: dueDate,
    notes,
    created_by: user.id
  }));
  const { data: inserted, error } = await db.from('fee_invoices').insert(rows).select('id,student_id,invoice_no');
  if (error) throw new Error('Bulk fee invoice generation failed');
  await audit(db, user, 'fee_bulk_invoices_created', 'class', classId, { count: inserted.length, feeHead, academicYear, amount, dueDate });
  const netAmount = Math.round((amount - discount) * 100) / 100;
  try {
    await notifyStudentsAndParents(db, {
      schoolId: user.school_id,
      studentIds: activeIds,
      category: 'fees',
      eventDate: dueDate,
      buildForStudent: () => ({
        title: `Fee Invoice Issued: ${feeHead}`,
        body: `A fee invoice for ₹${netAmount.toFixed(2)} (${academicYear}) is due on ${dueDate}.`
      }),
      buildForParent: ({ studentName, classLabel }) => ({
        title: `Fee Invoice Issued: ${studentName}`,
        body: `${feeHead} invoice for ${studentName} (${classLabel}) of ₹${netAmount.toFixed(2)} is due on ${dueDate}.`
      })
    });
  } catch {}
  return { ok: true, createdCount: inserted.length, className: `${cls.name}${cls.section ? ' · ' + cls.section : ''}` };
}

async function createAccount(db, user, body) {
  requireUser(user, ['principal']);
  await rateLimit(`account:create:${user.id}`, 30, 3600);
  const role = textField(body.role, 'Account role', 3, 32);
  if (!['teacher', 'parent', 'librarian', 'accountant', 'transport_manager', 'hr_manager', 'admissions_officer', 'staff'].includes(role)) {
    fail(400, 'Choose a supported non-student staff or parent role. Student accounts must use the student roster workflow.');
  }
  const fullName = textField(body.fullName, 'Full name', 1, 120);
  const email = body.email ? textField(body.email, 'Email', 5, 254).toLowerCase() : null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email address.');
  const ids = role === 'parent' ? (Array.isArray(body.studentIds) ? [...new Set(body.studentIds)] : []) : [];
  if (role === 'parent' && (!ids.length || ids.length > 50 || ids.some(x => !validUuid(x)))) {
    fail(400, 'Select 1 to 50 linked children for a parent account.');
  }
  const prefixes = { teacher: 'ARX-TCH-', parent: 'ARX-PAR-', librarian: 'ARX-LIB-', accountant: 'ARX-FIN-', transport_manager: 'ARX-TRN-', hr_manager: 'ARX-HR-', admissions_officer: 'ARX-ADM-', staff: 'ARX-STF-' };
  const loginId = randomId(prefixes[role], 6);
  const password = randomPassword(20);
  const h = await hashPassword(password);
  const { data: result, error } = await db.rpc('create_school_account_with_links', {
    p_school_id: user.school_id, p_created_by: user.id, p_role: role, p_login_id: loginId,
    p_email: email, p_full_name: fullName, p_password_salt: h.password_salt, p_password_hash: h.password_hash, p_student_ids: ids
  });
  if (error) {
    if (error.code === '23505') fail(409, 'This login ID or email is already in use. Retry with another email.');
    console.error('[ArixSchool modules] account RPC', error.code || error.message);
    throw new Error('Account creation failed');
  }
  if (!result?.ok) {
    const errors = {
      invalid_role: 'Unsupported account role.', forbidden: 'Only the principal may create accounts.',
      invalid_account: 'Account details are invalid.', invalid_email: 'Enter a valid email address.',
      invalid_children: 'Select 1 to 50 children for a parent account.', duplicate_child: 'A child was selected more than once.',
      child_not_found: 'One or more selected children could not be found in this school.',
      children_only_for_parent: 'Child links are only allowed for parent accounts.',
      conflict: 'The email or login ID is already in use.'
    };
    if (result?.error === 'conflict') fail(409, errors.conflict);
    fail(400, errors[result?.error] || 'Account could not be created.');
  }
  await audit(db, user, 'school_account_created', 'school_user', result.user_id, { role, loginId, hasEmail: Boolean(email), childCount: ids.length });
  return {
    ok: true,
    account: { id: result.user_id, role, loginId, fullName, email },
    credentials: { loginId, password },
    emailLoginAvailable: Boolean(email),
    message: email ? 'Account created. Share the ID/password securely; email OTP can be used because an email was registered.' : 'Account created. Save the ID and password now; the password is shown once.'
  };
}

async function listAccounts(db, user) {
  requireUser(user, ['principal']);
  const rows = await qRows(db.from('school_users').select('id,role,login_id,email,full_name,active,created_at').eq('school_id', user.school_id).neq('role', 'student').order('created_at', { ascending: false }).limit(1000), 'school accounts');
  return { ok: true, accounts: rows };
}

async function setUserEmail(db, user, body) {
  requireUser(user, ['principal']);
  const userId = textField(body.userId, 'User ID', 36, 36);
  if (!validUuid(userId)) fail(400, 'User ID is invalid.');
  const email = body.email ? textField(body.email, 'Email', 5, 254).toLowerCase() : null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email address.');
  const target = await qOne(db.from('school_users').select('id,role,login_id,full_name').eq('id', userId).eq('school_id', user.school_id).maybeSingle(), 'user email target');
  if (!target || target.role === 'student') fail(404, 'A non-student account could not be found.');
  const { data, error } = await db.from('school_users').update({ email }).eq('id', userId).eq('school_id', user.school_id).select('id,role,login_id,full_name,email').maybeSingle();
  if (error) {
    if (error.code === '23505') fail(409, 'That email is already assigned to another account in this school.');
    throw new Error('Email update failed');
  }
  if (!data) fail(404, 'Account not found.');
  await audit(db, user, 'school_account_email_updated', 'school_user', userId, { emailSet: Boolean(email) });
  return { ok: true, account: data };
}

async function feeList(db, user, body) {
  requireUser(user, ['principal', 'accountant', 'parent', 'student']);
  const limit = Math.min(100, Math.max(1, Number.parseInt(body.limit, 10) || 50));
  let q = db.from('fee_invoices').select('*').eq('school_id', user.school_id).order('created_at', { ascending: false }).limit(limit);
  if (user.role === 'student') q = q.eq('student_id', user.id);
  else if (user.role === 'parent') {
    const ids = await linkedStudentIds(db, user);
    if (!ids.length) return { invoices: [], payments: [] };
    q = q.in('student_id', ids);
  }
  if (body.status) q = q.eq('status', textField(body.status, 'Status', 1, 20));
  const invoices = await qRows(q, 'fee invoice list');
  const invoiceIds = invoices.map(i => i.id);
  let payments = [];
  if (invoiceIds.length) {
    payments = await qRows(
      db.from('fee_payments').select('id,invoice_id,amount,method,reference,status,recorded_at,confirmed_at,recorded_by,confirmed_by')
        .eq('school_id', user.school_id).in('invoice_id', invoiceIds).order('recorded_at', { ascending: false }).limit(500),
      'fee payment list'
    );
  }
  const ids = [...new Set(invoices.map(i => i.student_id))];
  const users = ids.length ? await qRows(db.from('school_users').select('id,full_name,login_id').eq('school_id', user.school_id).in('id', ids).limit(100), 'fee student names') : [];
  const byId = new Map(users.map(u => [u.id, u]));
  const isFamily = user.role === 'student' || user.role === 'parent';

  const safePayments = isFamily
    ? payments.map(({ recorded_by, confirmed_by, ...rest }) => rest)
    : payments;

  return {
    invoices: invoices.map(i => {
      const confirmedPaid = payments.filter(p => p.invoice_id === i.id && p.status === 'confirmed').reduce((n, p) => n + Number(p.amount), 0);
      if (isFamily) {
        const { created_by, notes, ...safeInv } = i;
        return { ...safeInv, student: byId.get(i.student_id) || null, confirmed_paid: confirmedPaid };
      }
      return { ...i, student: byId.get(i.student_id) || null, confirmed_paid: confirmedPaid };
    }),
    payments: safePayments
  };
}

async function feeCreateInvoice(db, user, body) {
  requireUser(user, ['principal', 'accountant']);
  const studentId = textField(body.studentId, 'Student ID', 36, 36);
  if (!validUuid(studentId)) fail(400, 'Student ID is invalid.');
  const student = await qOne(db.from('school_users').select('id,role,active').eq('id', studentId).eq('school_id', user.school_id).maybeSingle(), 'invoice student');
  if (!student || student.role !== 'student' || !student.active) fail(400, 'Choose an active student in this school.');
  const feeHead = textField(body.feeHead, 'Fee category', 1, 100);
  const academicYear = textField(body.academicYear, 'Academic year', 2, 30);
  const amount = Number(body.amount);
  const discount = body.discount === undefined || body.discount === '' ? 0 : Number(body.discount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000000) fail(400, 'Invoice amount must be greater than zero.');
  if (!Number.isFinite(discount) || discount < 0 || discount > amount) fail(400, 'Discount must be between zero and the gross fee.');
  const dueDate = textField(body.dueDate, 'Due date', 10, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || new Date(`${dueDate}T00:00:00Z`).toISOString().slice(0, 10) !== dueDate) fail(400, 'Due date is invalid.');
  const invoiceNo = randomId('ARX-FEE-', 6);
  const netAmount = Math.round((amount - discount) * 100) / 100;
  const { data, error } = await db.from('fee_invoices').insert({
    school_id: user.school_id, student_id: studentId, invoice_no: invoiceNo, academic_year: academicYear,
    fee_head: feeHead, amount: Math.round(amount * 100) / 100, discount_amount: Math.round(discount * 100) / 100,
    due_date: dueDate, notes: body.notes ? textField(body.notes, 'Notes', 0, 2000) : '', created_by: user.id
  }).select('*').single();
  if (error) {
    if (error.code === '23505') fail(409, 'Invoice number conflict. Please retry.');
    throw new Error('Invoice creation failed');
  }
  await audit(db, user, 'fee_invoice_created', 'fee_invoice', data.id, { invoiceNo, amount, discount });
  // Notify student & parents (without internal notes)
  await notifyStudentsAndParents(db, {
    schoolId: user.school_id,
    studentIds: [studentId],
    category: 'fees',
    eventDate: dueDate,
    buildForStudent: () => ({
      title: `Fee Invoice Issued: ${feeHead}`,
      body: `Invoice ${invoiceNo} for ₹${netAmount.toFixed(2)} (${academicYear}) is due on ${dueDate}.`
    }),
    buildForParent: ({ studentName, classLabel }) => ({
      title: `Fee Invoice for ${studentName}: ${feeHead}`,
      body: `Invoice ${invoiceNo} for ${studentName} (${classLabel}) — ₹${netAmount.toFixed(2)}, due on ${dueDate}.`
    })
  });
  return { ok: true, invoice: data };
}

async function feeRecordPayment(db, user, body) {
  requireUser(user, ['principal', 'accountant']);
  const invoiceId = textField(body.invoiceId, 'Invoice ID', 36, 36);
  if (!validUuid(invoiceId)) fail(400, 'Invoice ID is invalid.');
  const invoice = await qOne(db.from('fee_invoices').select('id,status,amount,discount_amount').eq('id', invoiceId).eq('school_id', user.school_id).maybeSingle(), 'payment invoice');
  if (!invoice || invoice.status === 'cancelled') fail(404, 'Open invoice could not be found.');
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000000) fail(400, 'Payment amount must be greater than zero.');
  const method = textField(body.method, 'Payment method', 1, 30);
  if (!['cash', 'cheque', 'bank_transfer'].includes(method)) fail(400, 'Online payments are unavailable until a payment provider and server-side verification are configured. Select cash, cheque or bank transfer for an actually received payment.');
  const idempotencyKey = body.idempotencyKey ? textField(body.idempotencyKey, 'Idempotency key', 12, 128) : crypto.randomUUID();
  const reference = body.reference ? textField(body.reference, 'Receipt / transaction reference', 1, 160) : '';
  const { data, error } = await db.from('fee_payments').insert({
    school_id: user.school_id, invoice_id: invoiceId, amount: Math.round(amount * 100) / 100,
    method, reference, idempotency_key: idempotencyKey, status: 'pending', recorded_by: user.id
  }).select('*').single();
  if (error) {
    if (error.code === '23505') {
      const old = await qOne(db.from('fee_payments').select('*').eq('school_id', user.school_id).eq('idempotency_key', idempotencyKey).maybeSingle(), 'idempotent payment');
      if (old) return { ok: true, payment: old, idempotent: true };
      fail(409, 'A payment with this idempotency key already exists.');
    }
    throw new Error('Payment recording failed');
  }
  await audit(db, user, 'fee_payment_recorded', 'fee_payment', data.id, { invoiceId, amount, method, status: 'pending' });
  await notifyRoles(db, {
    schoolId: user.school_id,
    roles: ['principal', 'accountant'],
    excludeUserId: user.id,
    category: 'finance',
    title: 'Fee Payment Pending Verification',
    body: `${safeText(user.full_name, 80)} recorded a pending ${method.replace('_', ' ')} payment of ₹${Number(amount).toFixed(2)}. Verify and confirm in Fees.`
  });
  return { ok: true, payment: data, message: 'Payment recorded as pending. Confirm it only after the cash, cheque or bank transfer has actually been verified.' };
}

async function feeConfirmPayment(db, user, body) {
  requireUser(user, ['principal', 'accountant']);
  const paymentId = textField(body.paymentId, 'Payment ID', 36, 36);
  if (!validUuid(paymentId)) fail(400, 'Payment ID is invalid.');
  const { data, error } = await db.rpc('confirm_school_fee_payment', { p_school_id: user.school_id, p_payment_id: paymentId, p_confirmed_by: user.id });
  if (error) { console.error('[ArixSchool modules] confirm fee payment RPC', error.code || error.message); throw new Error('Payment confirmation failed'); }
  if (!data?.ok) {
    const map = {
      forbidden: [403, 'You cannot confirm payments.'],
      payment_not_found: [404, 'Payment not found.'],
      payment_not_pending: [409, 'Only pending payments can be confirmed.'],
      gateway_verification_required: [409, 'This online payment has not been verified by a gateway.'],
      invoice_unavailable: [409, 'The invoice is unavailable.'],
      payment_exceeds_balance: [409, `This payment exceeds the remaining balance (₹${Number(data.balance || 0).toFixed(2)}).`]
    };
    const e = map[data?.error] || [409, 'Payment could not be confirmed.'];
    fail(e[0], e[1]);
  }
  await audit(db, user, 'fee_payment_confirmed', 'fee_payment', paymentId, { status: 'confirmed', invoiceStatus: data.invoice_status || 'paid' });
  // Notify student & parents that payment was confirmed
  try {
    const payRow = await qOne(db.from('fee_payments').select('invoice_id,amount,method').eq('school_id', user.school_id).eq('id', paymentId).maybeSingle(), 'notif payment');
    if (payRow?.invoice_id) {
      const invRow = await qOne(db.from('fee_invoices').select('student_id,invoice_no,fee_head').eq('school_id', user.school_id).eq('id', payRow.invoice_id).maybeSingle(), 'notif invoice');
      if (invRow?.student_id) {
        const amt = Number(payRow.amount || 0).toFixed(2);
        const invNo = safeText(invRow.invoice_no, 40);
        const head = safeText(invRow.fee_head, 80);
        await notifyStudentsAndParents(db, {
          schoolId: user.school_id,
          studentIds: [invRow.student_id],
          category: 'fees',
          buildForStudent: () => ({
            title: `Fee Payment Confirmed: ${head}`,
            body: `Payment of ₹${amt} for invoice ${invNo} has been confirmed.`
          }),
          buildForParent: ({ studentName }) => ({
            title: `Fee Payment Confirmed: ${studentName}`,
            body: `Payment of ₹${amt} for ${studentName} (${head} · ${invNo}) has been confirmed.`
          })
        });
        await notifyRoles(db, {
          schoolId: user.school_id,
          roles: ['principal', 'accountant'],
          excludeUserId: user.id,
          category: 'finance',
          title: `Fee Payment Confirmed (${invNo})`,
          body: `${safeText(user.full_name, 80)} confirmed ₹${amt} for ${head} (${invNo}).`
        });
      }
    }
  } catch {}
  return { ok: true, result: data };
}

async function libraryBooks(db, user, body) {
  requireUser(user, ['principal', 'librarian']);
  let q = db.from('library_books').select('*').eq('school_id', user.school_id).order('title').limit(200);
  if (body.search) {
    const s = safeSearchToken(body.search, 100);
    if (s) q = q.or(`title.ilike.%${s}%,author.ilike.%${s}%,isbn.ilike.%${s}%`);
  }
  return { books: await qRows(q, 'library books') };
}

async function libraryCreateBook(db, user, body) {
  requireUser(user, ['principal', 'librarian']);
  const title = textField(body.title, 'Book title', 1, 180);
  const author = body.author ? textField(body.author, 'Author', 1, 180) : '';
  const isbn = body.isbn ? textField(body.isbn, 'ISBN', 1, 32) : '';
  const category = body.category ? textField(body.category, 'Category', 1, 80) : '';
  const shelfLocation = body.shelfLocation ? textField(body.shelfLocation, 'Shelf location', 1, 80) : '';
  const total = Number(body.totalCopies);
  if (!Number.isInteger(total) || total < 0 || total > 100000) fail(400, 'Copies must be a whole number between 0 and 100,000.');
  const { data, error } = await db.from('library_books').insert({
    school_id: user.school_id, title, author, isbn, category, shelf_location: shelfLocation,
    total_copies: total, available_copies: total, created_by: user.id
  }).select('*').single();
  if (error) {
    if (error.code === '23505') fail(409, 'This ISBN is already in the catalogue.');
    throw new Error('Book creation failed');
  }
  await audit(db, user, 'library_book_created', 'library_book', data.id, { title, isbn, totalCopies: total });
  return { ok: true, book: data };
}

async function libraryLoans(db, user, body) {
  requireUser(user, ['principal', 'librarian', 'student', 'parent']);
  let q = db.from('library_loans').select('*').eq('school_id', user.school_id).order('issued_at', { ascending: false }).limit(200);
  if (user.role === 'student') {
    q = q.eq('student_id', user.id);
  } else if (user.role === 'parent') {
    const ids = await linkedStudentIds(db, user);
    if (!ids.length) return { loans: [] };
    q = q.in('student_id', ids);
  }
  let parentIdsForLoans = null;
  if (user.role === 'parent') parentIdsForLoans = await linkedStudentIds(db, user);
  if (body.activeOnly !== false) q = q.is('returned_at', null);
  const hotLoans = await qRows(q, 'library loans');
  const loans = body.activeOnly === false
    ? await readLibraryLoansMerged(db, user.school_id, hotLoans, {
      studentId: user.role === 'student' ? user.id : null,
      studentIds: parentIdsForLoans,
      limit: 200
    })
    : hotLoans;
  const bookIds = [...new Set(loans.map(x => x.book_id))];
  const studentIds = [...new Set(loans.map(x => x.student_id))];
  const [books, students] = await Promise.all([
    bookIds.length ? qRows(db.from('library_books').select('id,title,author,isbn').eq('school_id', user.school_id).in('id', bookIds).limit(200), 'loan books') : [],
    studentIds.length ? qRows(db.from('school_users').select('id,full_name,login_id').eq('school_id', user.school_id).in('id', studentIds).limit(200), 'loan students') : []
  ]);
  const bm = new Map(books.map(x => [x.id, x]));
  const sm = new Map(students.map(x => [x.id, x]));
  const todayStr = new Date().toISOString().slice(0, 10);
  const isFamily = user.role === 'student' || user.role === 'parent';
  return {
    loans: loans.map(x => {
      const base = isFamily ? {
        id: x.id, book_id: x.book_id, student_id: x.student_id,
        issued_at: x.issued_at, due_date: x.due_date, returned_at: x.returned_at
      } : x;
      return {
        ...base,
        book: bm.get(x.book_id) || null,
        student: sm.get(x.student_id) || null,
        overdue: !x.returned_at && x.due_date < todayStr
      };
    })
  };
}

async function libraryIssue(db, user, body) {
  requireUser(user, ['principal', 'librarian']);
  const bookId = textField(body.bookId, 'Book ID', 36, 36);
  const studentId = textField(body.studentId, 'Student ID', 36, 36);
  if (!validUuid(bookId) || !validUuid(studentId)) fail(400, 'Choose a valid book and student.');
  const dueDate = textField(body.dueDate, 'Due date', 10, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || new Date(`${dueDate}T00:00:00Z`).toISOString().slice(0, 10) !== dueDate) fail(400, 'Due date is invalid.');
  const notes = body.notes ? textField(body.notes, 'Notes', 0, 1000) : '';
  const { data, error } = await db.rpc('issue_school_library_book', {
    p_school_id: user.school_id, p_book_id: bookId, p_student_id: studentId,
    p_due_date: dueDate, p_issued_by: user.id, p_notes: notes
  });
  if (error) throw new Error('Book issue failed');
  if (!data?.ok) {
    const map = {
      forbidden: [403, 'You cannot issue books.'],
      student_not_found: [404, 'Active student not found.'],
      book_not_found: [404, 'Active book not found.'],
      no_available_copies: [409, 'No copies are currently available.'],
      invalid_due_date: [400, 'Due date cannot be in the past.']
    };
    const e = map[data?.error] || [409, 'Book could not be issued.'];
    fail(e[0], e[1]);
  }
  await audit(db, user, 'library_book_issued', 'library_loan', data.loan_id, { bookId, studentId, dueDate });
  // Notify student & linked parents of library book issue
  try {
    const book = await qOne(db.from('library_books').select('title,author').eq('school_id', user.school_id).eq('id', bookId).maybeSingle(), 'notif library book');
    const bookTitle = safeText(book?.title || 'Library book', 100);
    await notifyStudentsAndParents(db, {
      schoolId: user.school_id,
      studentIds: [studentId],
      category: 'library',
      eventDate: dueDate,
      buildForStudent: () => ({
        title: `Library Book Issued: ${bookTitle}`,
        body: `You borrowed "${bookTitle}". Please return it by ${dueDate}.`
      }),
      buildForParent: ({ studentName, classLabel }) => ({
        title: `Library Book Issued: ${studentName}`,
        body: `${studentName} (${classLabel}) borrowed "${bookTitle}" from the school library. Due date: ${dueDate}.`
      })
    });
  } catch {}
  return { ok: true, loanId: data.loan_id };
}

async function libraryReturn(db, user, body) {
  requireUser(user, ['principal', 'librarian']);
  const loanId = textField(body.loanId, 'Loan ID', 36, 36);
  if (!validUuid(loanId)) fail(400, 'Loan ID is invalid.');
  // Fetch loan details before return so we can notify student & parents
  const loanInfo = await qOne(db.from('library_loans').select('student_id,book_id').eq('school_id', user.school_id).eq('id', loanId).maybeSingle(), 'notif return loan').catch(() => null);
  const { data, error } = await db.rpc('return_school_library_book', { p_school_id: user.school_id, p_loan_id: loanId, p_returned_by: user.id });
  if (error) throw new Error('Book return failed');
  if (!data?.ok) {
    const map = { forbidden: [403, 'You cannot return books.'], loan_not_found: [404, 'Loan not found.'] };
    const e = map[data?.error] || [409, 'Book could not be returned.'];
    fail(e[0], e[1]);
  }
  await audit(db, user, 'library_book_returned', 'library_loan', loanId, {});
  try {
    if (loanInfo?.student_id) {
      const book = loanInfo.book_id ? await qOne(db.from('library_books').select('title').eq('school_id', user.school_id).eq('id', loanInfo.book_id).maybeSingle(), 'notif returned book') : null;
      const bookTitle = safeText(book?.title || 'Library book', 100);
      await notifyStudentsAndParents(db, {
        schoolId: user.school_id,
        studentIds: [loanInfo.student_id],
        category: 'library',
        buildForStudent: () => ({
          title: `Library Book Returned: ${bookTitle}`,
          body: `Your return of "${bookTitle}" has been recorded by the library.`
        }),
        buildForParent: ({ studentName }) => ({
          title: `Library Book Returned: ${studentName}`,
          body: `${studentName} returned "${bookTitle}" to the school library.`
        })
      });
    }
  } catch {}
  return { ok: true, result: data };
}

async function canManageClass(db, user, classId) {
  if (user.role === 'principal') return true;
  if (user.role !== 'teacher') return false;
  const [a, s] = await Promise.all([
    qRows(db.from('teacher_class_assignments').select('id').eq('school_id', user.school_id).eq('teacher_id', user.id).eq('class_id', classId).limit(1), 'attendance class assignment'),
    qRows(db.from('school_subjects').select('id').eq('school_id', user.school_id).eq('teacher_id', user.id).eq('class_id', classId).limit(1), 'attendance subject assignment')
  ]);
  return Boolean(a.length || s.length);
}

async function periodAttendanceList(db, user, body) {
  requireUser(user, ['principal', 'teacher']);
  const classId = textField(body.classId, 'Class ID', 36, 36);
  if (!validUuid(classId)) fail(400, 'Class is required.');
  if (!(await canManageClass(db, user, classId))) fail(403, 'You are not assigned to this class.');
  const date = textField(body.date, 'Attendance date', 10, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) fail(400, 'Attendance date is invalid.');
  let q = db.from('period_attendance').select('*').eq('school_id', user.school_id).eq('class_id', classId).eq('attendance_date', date).order('period_label').limit(1000);
  if (body.periodLabel) q = q.eq('period_label', textField(body.periodLabel, 'Period', 1, 40));
  const hotRows = await qRows(q, 'period attendance');
  const rows = await readAttendanceMerged(db, user.school_id, hotRows, {
    classId,
    fromDate: date,
    toDate: date,
    periodLabel: body.periodLabel ? textField(body.periodLabel, 'Period', 1, 40) : null,
    isPeriod: true,
    limit: 1000
  });
  const ids = [...new Set(rows.map(x => x.student_id))];
  const users = ids.length ? await qRows(db.from('school_users').select('id,full_name,login_id').eq('school_id', user.school_id).in('id', ids).limit(1000), 'attendance student names') : [];
  const byId = new Map(users.map(x => [x.id, x]));
  return { attendance: rows.map(x => ({ ...x, student: byId.get(x.student_id) || null })) };
}

async function periodAttendanceSave(db, user, body) {
  requireUser(user, ['principal', 'teacher']);
  const classId = textField(body.classId, 'Class ID', 36, 36);
  if (!validUuid(classId)) fail(400, 'Class is required.');
  if (!(await canManageClass(db, user, classId))) fail(403, 'You are not assigned to this class.');
  const date = textField(body.date, 'Attendance date', 10, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) fail(400, 'Attendance date is invalid.');
  const period = textField(body.periodLabel, 'Period', 1, 40);
  if (!Array.isArray(body.rows) || !body.rows.length || body.rows.length > 250) fail(400, 'Submit between 1 and 250 students at a time.');
  const ids = body.rows.map(x => x?.studentId);
  if (ids.some(x => !validUuid(x)) || new Set(ids).size !== ids.length) fail(400, 'Student IDs are invalid or duplicated.');
  const statusSet = new Set(['present', 'absent', 'late', 'excused']);
  for (const x of body.rows) { if (!statusSet.has(x.status)) fail(400, 'Choose a valid attendance status for each student.'); }
  const profiles = await qRows(db.from('student_profiles').select('user_id').eq('school_id', user.school_id).eq('class_id', classId).in('user_id', ids).limit(250), 'attendance roster');
  if (profiles.length !== ids.length) fail(400, 'Every student must belong to the selected class.');
  const rows = body.rows.map(x => ({
    school_id: user.school_id, class_id: classId, student_id: x.studentId, attendance_date: date,
    period_label: period, status: x.status, remarks: x.remarks ? textField(x.remarks, 'Remarks', 0, 500) : '',
    marked_by: user.id, updated_at: new Date().toISOString()
  }));
  const { data, error } = await db.from('period_attendance').upsert(rows, { onConflict: 'school_id,student_id,attendance_date,period_label' }).select('id');
  if (error) throw new Error('Period attendance save failed');
  await audit(db, user, 'period_attendance_saved', 'class', classId, { date, period, count: rows.length });
  // Notify students & linked parents for period attendance
  const statusByStudent = new Map(rows.map(r => [r.student_id, r.status]));
  await notifyStudentsAndParents(db, {
    schoolId: user.school_id,
    studentIds: ids,
    category: 'attendance',
    eventDate: date,
    buildForStudent: ({ studentId, classLabel }) => {
      const st = statusByStudent.get(studentId) || 'present';
      return {
        title: `Period Attendance (${period}): ${st.toUpperCase()}`,
        body: `You were marked ${st} for ${period} on ${date} (${classLabel}).`
      };
    },
    buildForParent: ({ studentId, studentName, classLabel }) => {
      const st = statusByStudent.get(studentId) || 'present';
      return {
        title: `Period Attendance: ${studentName} (${period})`,
        body: `${studentName} (${classLabel}) was marked ${st} in ${period} on ${date}.`
      };
    }
  });
  return { ok: true, saved: data?.length || rows.length, message: 'Attendance saved. Students and linked guardians have been notified.' };
}

async function bootstrap(db, user) {
  const schema = ROLE_MODULES[user.role] || [];
  const school = await qOne(db.from('schools').select('id,name,school_code').eq('id', user.school_id).maybeSingle(), 'school profile').catch(() => null);
  const studentLim = ['principal', 'admissions_officer'].includes(user.role) ? 2500 : 1000;
  const [classes, students] = await Promise.all([
    qRows(db.from('school_classes').select('id,name,section').eq('school_id', user.school_id).order('name').limit(1000), 'classes').catch(() => []),
    ['principal', 'teacher', 'librarian', 'accountant', 'admissions_officer', 'transport_manager', 'staff'].includes(user.role)
      ? qRows(db.from('student_profiles').select('user_id,class_id,roll_no').eq('school_id', user.school_id).order('created_at', { ascending: false }).limit(studentLim), 'student profiles')
          .catch(() => qRows(db.from('student_profiles').select('user_id,class_id,roll_no').eq('school_id', user.school_id).limit(studentLim), 'student profiles fallback').catch(() => []))
      : Promise.resolve([])
  ]);
  let allowedClasses = classes;
  if (user.role === 'teacher' || user.role === 'student') {
    const ids = await classesForUser(db, user);
    allowedClasses = classes.filter(c => ids.includes(c.id));
  } else if (user.role === 'parent') {
    const ids = await linkedClassIds(db, user);
    allowedClasses = classes.filter(c => ids.includes(c.id));
  }
  let filteredStudents = students;
  if (user.role === 'teacher') {
    const ids = new Set(allowedClasses.map(c => c.id));
    filteredStudents = students.filter(s => ids.has(s.class_id));
  } else if (user.role === 'parent' || user.role === 'student') {
    filteredStudents = [];
  }
  const studentIds = filteredStudents.map(x => x.user_id);
  const names = await qRowsInChunks(chunk => db.from('school_users').select('id,full_name,login_id,active').eq('school_id', user.school_id).eq('role', 'student').in('id', chunk).limit(200), studentIds, 'student names');
  const nm = new Map(names.map(x => [x.id, x]));
  const canSeeStaff = ['principal', 'teacher', 'hr_manager', 'admissions_officer', 'transport_manager', 'accountant', 'librarian', 'staff'].includes(user.role);
  const canSeeBooks = ['principal', 'librarian', 'student', 'parent'].includes(user.role);
  const [staffRows, subjectRows, bookRows, routeRows] = await Promise.all([
    canSeeStaff
      ? qRows(db.from('school_users').select('id,full_name,role,login_id').eq('school_id', user.school_id).neq('role', 'student').eq('active', true).order('full_name').limit(500), 'staff directory').catch(() => [])
      : Promise.resolve([]),
    allowedClasses.length
      ? qRowsInChunks(chunk => db.from('school_subjects').select('id,name,class_id,teacher_id').eq('school_id', user.school_id).in('class_id', chunk).order('name').limit(500), allowedClasses.map(c => c.id), 'subjects').catch(() => [])
      : Promise.resolve([]),
    canSeeBooks
      ? qRows(db.from('library_books').select('id,title,author,isbn,available_copies,total_copies').eq('school_id', user.school_id).eq('status', 'active').order('title').limit(500), 'library books').catch(() => [])
      : Promise.resolve([]),
    ['principal', 'transport_manager', 'staff', 'student', 'parent'].includes(user.role)
      ? qRows(db.from('school_module_records').select('id,title,data').eq('school_id', user.school_id).eq('module_key', 'transport').eq('status', 'active').limit(200), 'transport routes').catch(() => [])
      : Promise.resolve([])
  ]);
  const unpackedRoutes = unpackModuleRows(routeRows.filter(r => !isInternalStorageRow(r)));
  const uniqueRoutes = [...new Set(unpackedRoutes.map(r => r.data?.route_name).filter(Boolean))].sort();
  return {
    ok: true,
    school,
    user: { id: user.id, role: user.role, loginId: user.login_id, email: user.email, fullName: user.full_name },
    modules: schema,
    classes: allowedClasses,
    students: filteredStudents.map(p => ({ ...p, ...nm.get(p.user_id) })).filter(x => x.id && x.active !== false),
    staff: staffRows,
    subjects: subjectRows,
    books: bookRows,
    routes: uniqueRoutes
  };
}

async function handle(req, res) {
  assertPost(req);
  assertOrigin(req);
  assertSecrets();
  const body = await parseBody(req);
  const db = getClient();
  const ip = clientIp(req);
  await rateLimit(`modules:req:ip:${ip}`, 3600, 60);
  const user = await getSessionUser(req, db);
  requireUser(user);
  await rateLimit(`modules:req:user:${user.id}`, 300, 60);
  const action = textField(body.action, 'Action', 1, 60);
  if (MODULE_WRITE_ACTIONS.has(action)) {
    modulesReadCache.invalidatePrefix(`${user.school_id}:`);
    await bumpSchoolReadEpoch(user.school_id);
  }
  if (action === 'bootstrap') {
    const epoch = await getSchoolReadEpoch(user.school_id);
    const cacheKey = `${user.school_id}:e${epoch}:${user.id}:bootstrap`;
    const data = await modulesReadCache.getOrLoad(cacheKey, 5000, () => bootstrap(db, user));
    return json(res, 200, data);
  }
  if (action === 'list') return json(res, 200, { ok: true, ...await listModuleRecords(db, user, body) });
  if (action === 'create') return json(res, 201, { ok: true, record: await createModuleRecord(db, user, body) });
  if (action === 'update') return json(res, 200, { ok: true, record: await updateModuleRecord(db, user, body) });
  if (action === 'archive') return json(res, 200, { ok: true, ...await archiveModuleRecord(db, user, body) });
  if (action === 'restore') return json(res, 200, await restoreModuleRecord(db, user, body));
  if (action === 'revisions') return json(res, 200, await listRecordRevisions(db, user, body));
  if (action === 'create_account') return json(res, 201, await createAccount(db, user, body));
  if (action === 'set_user_email') return json(res, 200, await setUserEmail(db, user, body));
  if (action === 'list_accounts') return json(res, 200, await listAccounts(db, user));
  if (action === 'fee_list') return json(res, 200, { ok: true, ...await feeList(db, user, body) });
  if (action === 'fee_create_invoice') return json(res, 201, await feeCreateInvoice(db, user, body));
  if (action === 'fee_bulk_invoice') return json(res, 201, await feeBulkCreateInvoice(db, user, body));
  if (action === 'fee_record_payment') return json(res, 201, await feeRecordPayment(db, user, body));
  if (action === 'fee_confirm_payment') return json(res, 200, await feeConfirmPayment(db, user, body));
  if (action === 'library_books') return json(res, 200, { ok: true, ...await libraryBooks(db, user, body) });
  if (action === 'library_create_book') return json(res, 201, await libraryCreateBook(db, user, body));
  if (action === 'library_loans') return json(res, 200, { ok: true, ...await libraryLoans(db, user, body) });
  if (action === 'library_issue') return json(res, 201, await libraryIssue(db, user, body));
  if (action === 'library_return') return json(res, 200, await libraryReturn(db, user, body));
  if (action === 'attendance_period_list') return json(res, 200, { ok: true, ...await periodAttendanceList(db, user, body) });
  if (action === 'attendance_period_save') return json(res, 200, await periodAttendanceSave(db, user, body));
  fail(400, 'Unknown module action.');
}

module.exports = async function modulesHandler(req, res) {
  try { return await handle(req, res); }
  catch (error) { return sendError(res, error); }
};
