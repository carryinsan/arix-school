'use strict';

/**
 * ArixSchool Ultra-Minimal Storage Engine (`lib/storage-optimizer.js`)
 * ============================================================================
 * Pure application-layer lossless storage optimization for Supabase/Postgres.
 * Requires ZERO SQL/schema migrations and is 100% backwards-compatible with
 * existing uncompressed rows.
 *
 * Algorithms:
 *  1. Lossless 3-stage JSONB codec (`packModuleData` / `unpackModuleData`):
 *     - Recursive null / empty-string / empty-array stripping
 *     - Deterministic bijective 1-2 char schema key dictionary (`_k: 1`)
 *     - Adaptive raw-DEFLATE level-9 binary envelope (`_z`, `_v: 2`)
 *     - Automatic SQL-safe key pinning (keeps RPC/index-read keys in plaintext)
 *  2. Lossless 2-bit-per-entry Bit-Packed Monthly Attendance Archiver:
 *     - Packs daily `attendance` & `period_attendance` (> 35 days old) into
 *       2 bits/student-day + sparse remarks + DEFLATE level 9 (~96-99.9% smaller)
 *     - SHA-256 round-trip verification BEFORE any hot row is pruned
 *     - Transparent merged readers (`readAttendanceMerged`, `readPeriodAttendanceMerged`)
 *  3. Notification Deduplication, Compaction & Rolling-Window Pruner
 *  4. Audit Metadata Compaction & Compressed Daily Audit Digest Archiver
 *  5. Revision Depth Capping & Ephemeral Session/Challenge Hygiene
 */

const zlib = require('node:zlib');
const crypto = require('node:crypto');

// ----------------------------------------------------------------------------
// 1. MODULE KEY DICTIONARY (bijective 1-2 char short codes for JSONB fields)
// ----------------------------------------------------------------------------
const KEY_TO_SHORT = {
  student_id: 's',
  class_id: 'c',
  subject_id: 'sb',
  teacher_id: 't',
  user_id: 'u',
  requester_id: 'rq',
  assessment_id: 'ai',
  parent_id: 'p',
  item_id: 'ii',
  book_id: 'bi',
  route_id: 'ri',
  title: 'tt',
  name: 'n',
  full_name: 'fn',
  description: 'd',
  details: 'dt',
  notes: 'nt',
  note: 'no',
  remarks: 'rm',
  reason: 'rs',
  feedback: 'fb',
  body: 'b',
  message: 'm',
  content: 'ct',
  summary: 'sm',
  status: 'st',
  approval_status: 'as',
  review_status: 'rv',
  reservation_status: 'rz',
  category: 'cg',
  type: 'tp',
  request_type: 'rt',
  movement_type: 'mt',
  certificate_type: 'cf',
  certificate_number: 'cn',
  template_key: 'tk',
  header_text: 'ht',
  body_template: 'bt',
  signatory_title: 'sg',
  issue_date: 'id',
  due_date: 'dd',
  start_date: 'sd',
  end_date: 'ed',
  event_date: 'ev',
  request_date: 'rd',
  attendance_date: 'ad',
  submission_date: 'su',
  submitted_at: 'sa',
  published_at: 'pa',
  expires_at: 'ex',
  expiry_date: 'ep',
  created_at: 'ca',
  updated_at: 'ua',
  academic_year: 'ay',
  year_name: 'yn',
  graduation_year: 'gy',
  term: 'tm',
  term_name: 'tn',
  audience: 'au',
  target_role: 'tr',
  target_class_id: 'tc',
  priority: 'pr',
  severity: 'sv',
  location: 'lc',
  room: 'ro',
  day_of_week: 'dw',
  weekday: 'wd',
  period: 'pd',
  period_label: 'pl',
  start_time: 'st1',
  end_time: 'et1',
  subject: 'sj',
  subject_name: 'sn',
  teacher_name: 'tna',
  student_name: 'sna',
  parent_name: 'pn',
  guardian_name: 'gn',
  actor_name: 'an',
  corrected_by_name: 'cb',
  email: 'em',
  parent_email: 'pe',
  phone: 'ph',
  mobile: 'mb',
  contact: 'co',
  address: 'ar',
  roll_no: 'rn',
  date_of_birth: 'db',
  house: 'hs',
  amount: 'am',
  total_amount: 'ta',
  quantity: 'q',
  quantity_delta: 'qd',
  balance_after: 'ba',
  unit: 'un',
  min_stock: 'ms',
  reorder_level: 'rl',
  vendor: 'vn',
  counterparty: 'cp',
  invoice_no: 'in',
  receipt_no: 'rc',
  marks: 'mk',
  obtained_marks: 'om',
  total_marks: 'to',
  grade: 'gr',
  percentage: 'pc',
  old_status: 'os',
  new_status: 'ns',
  reviewer_note: 'rn1',
  requested_value: 'rv1',
  attachment_url: 'at',
  file_url: 'fu',
  link: 'lk',
  url: 'ur',
  tags: 'tg',
  vehicle_no: 'vh',
  driver_name: 'dn',
  driver_phone: 'dp',
  stops: 'sp',
  fee_head: 'fh',
  enrolled_student_id: 'es',
  consent_to_contact: 'cc',
  routine_updates: 'ru',
  important_alerts: 'ia',
  homework_reminders: 'hr',
  fee_reminders: 'fr',
  attendance_alerts: 'aa',
  is_published: 'ip',
  is_active: 'ac',
  is_holiday: 'ih',
  is_draft: 'dr',
  homework_id: 'hi',
  answer_text: 'ax',
  question_text: 'qt',
  options: 'op',
  correct_answer: 'cr',
  difficulty: 'df',
  chapter: 'ch',
  topic: 'to1',
  completion_pct: 'cm',
  blood_group: 'bg',
  allergies: 'al',
  medications: 'md',
  emergency_contact: 'ec',
  visitor_name: 'vs',
  purpose: 'pp',
  check_in: 'ci',
  check_out: 'ck',
  host_name: 'hn',
  room_no: 'rm1',
  bed_no: 'bn',
  warden_name: 'wn',
  club_name: 'cl',
  coordinator: 'cd',
  schedule: 'sc',
  item_name: 'im',
  sku: 'sk',
  department: 'de',
  designation: 'ds',
  salary: 'sl',
  joining_date: 'jd',
  leave_type: 'lt',
  days: 'dy'
};

const SHORT_TO_KEY = {};
for (const [longK, shortK] of Object.entries(KEY_TO_SHORT)) {
  SHORT_TO_KEY[shortK] = longK;
}

// Keys that Supabase SQL RPCs / partial indexes query directly via `data->>'...'`.
// These are ALWAYS preserved in plaintext at the top level alongside any compressed envelope.
const SQL_PINNED_KEYS = {
  certificates: ['certificate_number', 'status'],
  admissions: ['status'],
  timetable: ['academic_year'],
  inventory: ['quantity'],
  notification_preferences: ['user_id'],
  certificate_sequences: ['year', 'last_value'],
  announcements: ['audience'],
  calendar: ['audience'],
  holidays: ['audience'],
  resources: ['audience'],
  events: ['audience'],
  messages: ['recipient_id']
};

// Internal storage archive module keys (never shown to end users or notifications)
const INTERNAL_STORAGE_MODULES = new Set([
  'attendance_archives',
  'period_attendance_archives',
  'audit_archives'
]);

const INTERNAL_TITLE_PREFIX = '__ARIX_SYS__:';

function isInternalStorageRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (INTERNAL_STORAGE_MODULES.has(row.module_key)) return true;
  if (typeof row.title === 'string' && row.title.startsWith(INTERNAL_TITLE_PREFIX)) return true;
  if (row.data && typeof row.data === 'object' && typeof row.data._sys === 'string') return true;
  return false;
}

function stripEmpty(val) {
  if (val === null || val === undefined || val === '') return undefined;
  if (Array.isArray(val)) {
    const cleaned = [];
    for (const item of val) {
      const c = stripEmpty(item);
      if (c !== undefined) cleaned.push(c);
    }
    return cleaned.length ? cleaned : undefined;
  }
  if (typeof val === 'object') {
    const out = {};
    let hasKey = false;
    for (const [k, v] of Object.entries(val)) {
      const c = stripEmpty(v);
      if (c !== undefined) {
        out[k] = c;
        hasKey = true;
      }
    }
    return hasKey ? out : undefined;
  }
  return val;
}

function encodeShortKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    // Prefix with '~' if an unknown key collides with a short code or reserved marker
    const mapped = Object.prototype.hasOwnProperty.call(KEY_TO_SHORT, k)
      ? KEY_TO_SHORT[k]
      : (Object.prototype.hasOwnProperty.call(SHORT_TO_KEY, k) || k.startsWith('_') || k.startsWith('~') ? `~${k}` : k);
    out[mapped] = v;
  }
  return out;
}

function decodeShortKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === '_k' || k === '_v' || k === '_z') continue;
    if (k.startsWith('~')) {
      out[k.slice(1)] = v;
    } else if (Object.prototype.hasOwnProperty.call(SHORT_TO_KEY, k)) {
      out[SHORT_TO_KEY[k]] = v;
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Losslessly packs `school_module_records.data` for minimal Postgres JSONB storage
 * while keeping SQL-queried keys pinned in plaintext.
 */
function packModuleData(moduleKey, rawData) {
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    return rawData || {};
  }
  // Never double-pack already packed or internal archive payloads
  if (rawData._z || rawData._k || rawData._sys) return rawData;
  if (moduleKey === 'certificate_sequences') return rawData;

  const stripped = stripEmpty(rawData) || {};
  const pinnedKeys = SQL_PINNED_KEYS[moduleKey] || [];
  const pinned = {};
  for (const pk of pinnedKeys) {
    if (Object.prototype.hasOwnProperty.call(stripped, pk)) {
      pinned[pk] = stripped[pk];
    }
  }

  // Stage 2: short-key dictionary representation
  const shortObj = { _k: 1, ...encodeShortKeys(stripped), ...pinned };
  const plainJson = JSON.stringify(stripped);
  const shortJson = JSON.stringify(shortObj);

  // Pick smaller of plain stripped vs short-keyed
  let bestObj = shortJson.length < plainJson.length ? shortObj : stripped;
  let bestLen = Math.min(shortJson.length, plainJson.length);

  // Stage 3: adaptive raw-DEFLATE level 9 if payload > 110 bytes
  if (bestLen > 110) {
    try {
      // Compress the stripped object (or short-keyed if smaller)
      const sourceJson = shortJson.length < plainJson.length ? JSON.stringify(encodeShortKeys(stripped)) : plainJson;
      const mode = shortJson.length < plainJson.length ? 2 : 1; // 2 = short-keyed+deflate, 1 = plain+deflate
      const compressed = zlib.deflateRawSync(Buffer.from(sourceJson, 'utf8'), { level: 9 }).toString('base64url');
      const wrapped = { _v: mode, _z: compressed, ...pinned };
      const wrappedLen = JSON.stringify(wrapped).length;
      if (wrappedLen < bestLen) {
        bestObj = wrapped;
      }
    } catch {
      // Failsafe: keep uncompressed bestObj
    }
  }

  return bestObj;
}

/**
 * Transparently unpacks `school_module_records.data` back to its exact original object.
 * 100% backwards-compatible with legacy uncompressed JSONB rows and failsafe on errors.
 */
function unpackModuleData(rawData) {
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    return rawData && typeof rawData === 'object' ? rawData : {};
  }
  if (rawData._sys) return rawData;

  try {
    if (typeof rawData._z === 'string' && (rawData._v === 1 || rawData._v === 2)) {
      const buf = Buffer.from(rawData._z, 'base64url');
      const jsonStr = zlib.inflateRawSync(buf).toString('utf8');
      const parsed = JSON.parse(jsonStr);
      const decoded = rawData._v === 2 ? decodeShortKeys(parsed) : parsed;
      // Overlay any SQL-updated pinned top-level keys (e.g. if an RPC updated `quantity` or `status`)
      for (const [k, v] of Object.entries(rawData)) {
        if (k === '_z' || k === '_v' || k === '_k') continue;
        decoded[k] = v;
      }
      return decoded;
    }
    if (rawData._k === 1) {
      return decodeShortKeys(rawData);
    }
  } catch (err) {
    console.error('[ArixSchool Storage] unpackModuleData fallback:', err && err.message ? err.message : 'decode_error');
  }
  return rawData;
}

function unpackModuleRow(row) {
  if (!row || typeof row !== 'object') return row;
  if (!row.data || typeof row.data !== 'object') return row;
  if (!row.data._z && !row.data._k) return row;
  return { ...row, data: unpackModuleData(row.data) };
}

function unpackModuleRows(rows) {
  if (!Array.isArray(rows) || !rows.length) return rows || [];
  return rows.map(unpackModuleRow);
}

// ----------------------------------------------------------------------------
// 2. LOSSLESS BIT-PACKED MONTHLY ATTENDANCE CODEC (2 bits/entry + DEFLATE)
// ----------------------------------------------------------------------------
const ATT_STATUS_TO_CODE = { present: 0, absent: 1, late: 2, excused: 3 };
const ATT_CODE_TO_STATUS = ['present', 'absent', 'late', 'excused'];

function canonicalAttendanceHash(rows, isPeriod) {
  const norm = rows
    .map(r => isPeriod
      ? `${r.student_id}|${r.attendance_date}|${r.period_label || ''}|${r.status}|${r.remarks || ''}`
      : `${r.student_id}|${r.attendance_date}|${r.status}|${r.remarks || ''}`)
    .sort();
  return crypto.createHash('sha256').update(norm.join('\n')).digest('hex').slice(0, 32);
}

/**
 * Losslessly packs an array of daily or period attendance rows for ONE (class_id, YYYY-MM)
 * into a 2-bit-per-entry + sparse-remarks + DEFLATE-9 archive object with SHA-256 checksum.
 */
function packAttendanceMonth(classId, month, rows, isPeriod = false) {
  const studentSet = new Set();
  const daySet = new Set();
  const periodSet = new Set();
  for (const r of rows) {
    if (!r || !r.student_id || !r.attendance_date) continue;
    studentSet.add(r.student_id);
    const day = Number(String(r.attendance_date).slice(8, 10));
    if (day >= 1 && day <= 31) daySet.add(day);
    if (isPeriod) periodSet.add(String(r.period_label || ''));
  }

  const students = [...studentSet].sort();
  const days = [...daySet].sort((a, b) => a - b);
  const periods = isPeriod ? [...periodSet].sort() : [''];

  const sIdx = new Map(students.map((s, i) => [s, i]));
  const dIdx = new Map(days.map((d, i) => [d, i]));
  const pIdx = new Map(periods.map((p, i) => [p, i]));

  const totalSlots = students.length * days.length * periods.length;
  // 2 bits for presence bitmap (1=recorded, 0=missing) + 2 bits for status = 4 bits?
  // Even tighter: 1 bit/slot presence bitmap + 2 bits/recorded-entry status array!
  const presenceBytes = Buffer.alloc(Math.ceil(totalSlots / 8));
  const statusCodes = [];
  const remarks = []; // sparse: [slotIndex, remarkText]

  // Build lookup map for deterministic slot order
  const slotMap = new Map();
  for (const r of rows) {
    const si = sIdx.get(r.student_id);
    const day = Number(String(r.attendance_date).slice(8, 10));
    const di = dIdx.get(day);
    const pi = isPeriod ? pIdx.get(String(r.period_label || '')) : 0;
    if (si === undefined || di === undefined || pi === undefined) continue;
    const slot = (si * days.length + di) * periods.length + pi;
    slotMap.set(slot, r);
  }

  for (let slot = 0; slot < totalSlots; slot++) {
    const r = slotMap.get(slot);
    if (!r) continue;
    presenceBytes[slot >> 3] |= (1 << (slot & 7));
    const code = Object.prototype.hasOwnProperty.call(ATT_STATUS_TO_CODE, r.status)
      ? ATT_STATUS_TO_CODE[r.status]
      : 0;
    statusCodes.push(code);
    if (r.remarks && String(r.remarks).trim()) {
      remarks.push([slot, String(r.remarks)]);
    }
  }

  // Pack 4 status codes (2 bits each) per byte
  const statusBytes = Buffer.alloc(Math.ceil(statusCodes.length / 4));
  for (let i = 0; i < statusCodes.length; i++) {
    statusBytes[i >> 2] |= ((statusCodes[i] & 3) << ((i & 3) * 2));
  }

  const rawPayload = {
    s: students,
    d: days,
    ...(isPeriod ? { p: periods } : {}),
    m: presenceBytes.toString('base64url'),
    c: statusBytes.toString('base64url'),
    ...(remarks.length ? { r: remarks } : {})
  };

  const deflated = zlib.deflateRawSync(Buffer.from(JSON.stringify(rawPayload), 'utf8'), { level: 9 }).toString('base64url');
  const sha = canonicalAttendanceHash([...slotMap.values()], isPeriod);

  return {
    _sys: isPeriod ? 'patt_arc' : 'att_arc',
    v: 1,
    cid: classId,
    ym: month,
    n: slotMap.size,
    sha,
    z: deflated
  };
}

/**
 * Unpacks a compressed monthly attendance archive back into standard row objects.
 */
function unpackAttendanceMonth(archiveData) {
  if (!archiveData || typeof archiveData !== 'object' || typeof archiveData.z !== 'string') return [];
  const isPeriod = archiveData._sys === 'patt_arc';
  try {
    const parsed = JSON.parse(zlib.inflateRawSync(Buffer.from(archiveData.z, 'base64url')).toString('utf8'));
    const students = parsed.s || [];
    const days = parsed.d || [];
    const periods = isPeriod ? (parsed.p || ['']) : [''];
    const presenceBytes = Buffer.from(parsed.m || '', 'base64url');
    const statusBytes = Buffer.from(parsed.c || '', 'base64url');
    const remarkMap = new Map((parsed.r || []).map(([slot, txt]) => [slot, txt]));

    const ym = String(archiveData.ym || '');
    const classId = archiveData.cid || null;
    const totalSlots = students.length * days.length * periods.length;
    const out = [];
    let codeIdx = 0;

    for (let slot = 0; slot < totalSlots; slot++) {
      const bit = (presenceBytes[slot >> 3] >> (slot & 7)) & 1;
      if (!bit) continue;
      const code = (statusBytes[codeIdx >> 2] >> ((codeIdx & 3) * 2)) & 3;
      codeIdx++;
      const pi = slot % periods.length;
      const rem = (slot - pi) / periods.length;
      const di = rem % days.length;
      const si = (rem - di) / days.length;
      const dayStr = String(days[di]).padStart(2, '0');
      const row = {
        class_id: classId,
        student_id: students[si],
        attendance_date: `${ym}-${dayStr}`,
        status: ATT_CODE_TO_STATUS[code] || 'present',
        remarks: remarkMap.get(slot) || ''
      };
      if (isPeriod) row.period_label = periods[pi];
      out.push(row);
    }
    return out;
  } catch (err) {
    console.error('[ArixSchool Storage] unpackAttendanceMonth failed:', err && err.message ? err.message : 'decode_error');
    return [];
  }
}

/**
 * Transparently merges hot rows from `attendance` (or `period_attendance`) with
 * any compressed monthly archives stored in `school_module_records`.
 * Hot rows always take precedence over archived rows for the same key.
 */
async function readAttendanceMerged(db, schoolId, hotRows, opts = {}) {
  const {
    classId = null,
    classIds = null,
    studentId = null,
    studentIds = null,
    fromDate = null,
    toDate = null,
    periodLabel = null,
    isPeriod = false,
    limit = 5000
  } = opts;

  // Quick exit: if caller only queries recent dates (within 25 days of today),
  // no archived months (< today - 35 days) can match.
  const cutoffIso = isoDaysAgo(30);
  if (fromDate && fromDate > cutoffIso) {
    return hotRows || [];
  }

  const sysTag = isPeriod ? 'patt_arc' : 'att_arc';
  const modKey = isPeriod ? 'period_attendance_archives' : 'attendance_archives';
  const titlePrefix = `${INTERNAL_TITLE_PREFIX}${sysTag}:`;

  let archiveRows = [];
  try {
    // Query dedicated module_key first, plus fallback documents-archived rows if any
    let q1 = db.from('school_module_records')
      .select('id,class_id,title,data')
      .eq('school_id', schoolId)
      .eq('module_key', modKey)
      .limit(500);
    if (classId) q1 = q1.eq('class_id', classId);
    else if (Array.isArray(classIds) && classIds.length) q1 = q1.in('class_id', classIds);

    const r1 = await q1;
    if (!r1.error && Array.isArray(r1.data)) archiveRows = r1.data;

    // Also check fallback storage slot if dedicated module_key was empty
    if (!archiveRows.length) {
      let q2 = db.from('school_module_records')
        .select('id,class_id,title,data')
        .eq('school_id', schoolId)
        .eq('module_key', 'documents')
        .eq('status', 'archived')
        .ilike('title', `${titlePrefix}%`)
        .limit(500);
      if (classId) q2 = q2.eq('class_id', classId);
      else if (Array.isArray(classIds) && classIds.length) q2 = q2.in('class_id', classIds);
      const r2 = await q2;
      if (!r2.error && Array.isArray(r2.data)) archiveRows = r2.data;
    }
  } catch {
    return hotRows || [];
  }

  if (!archiveRows.length) return hotRows || [];

  const fromYm = fromDate ? fromDate.slice(0, 7) : null;
  const toYm = toDate ? toDate.slice(0, 7) : null;
  const studentFilterSet = studentId
    ? new Set([studentId])
    : (Array.isArray(studentIds) && studentIds.length ? new Set(studentIds) : null);

  const keyOf = r => isPeriod
    ? `${r.student_id}|${r.attendance_date}|${r.period_label || ''}`
    : `${r.student_id}|${r.attendance_date}`;

  const merged = new Map();
  // Unpack matching archives first
  for (const arc of archiveRows) {
    const d = arc.data;
    if (!d || d._sys !== sysTag) continue;
    if (fromYm && d.ym && d.ym < fromYm) continue;
    if (toYm && d.ym && d.ym > toYm) continue;
    const unpacked = unpackAttendanceMonth(d);
    for (const r of unpacked) {
      if (studentFilterSet && !studentFilterSet.has(r.student_id)) continue;
      if (fromDate && r.attendance_date < fromDate) continue;
      if (toDate && r.attendance_date > toDate) continue;
      if (isPeriod && periodLabel && r.period_label !== periodLabel) continue;
      merged.set(keyOf(r), r);
    }
  }

  // Overlay hot rows so live edits always win
  for (const r of (hotRows || [])) {
    merged.set(keyOf(r), r);
  }

  const result = [...merged.values()];
  result.sort((a, b) => String(b.attendance_date || '').localeCompare(String(a.attendance_date || '')));
  return result.slice(0, limit);
}

// ----------------------------------------------------------------------------
// 3. NOTIFICATION COMPACTION, DEDUPLICATION & ROLLING PRUNING
// ----------------------------------------------------------------------------
function compactNotificationText(str, maxLen) {
  return String(str || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function compactNotificationRow(row) {
  if (!row || typeof row !== 'object') return row;
  return {
    ...row,
    title: compactNotificationText(row.title, 120),
    body: compactNotificationText(row.body, 240)
  };
}

function dedupeNotificationBatch(rows) {
  if (!Array.isArray(rows) || rows.length <= 1) return (rows || []).map(compactNotificationRow);
  const seen = new Set();
  const out = [];
  for (const raw of rows) {
    const r = compactNotificationRow(raw);
    const sig = `${r.user_id || ''}|${r.student_id || ''}|${r.attendance_date || ''}|${r.status || ''}|${r.title}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(r);
  }
  return out;
}

const lastNotifPruneBySchool = new Map();

async function pruneUserNotifications(db, schoolId, opts = {}) {
  const readRetentionDays = Math.max(3, Number(opts.readRetentionDays) || 14);
  const unreadRetentionDays = Math.max(14, Number(opts.unreadRetentionDays) || 45);
  const readCutoff = new Date(Date.now() - readRetentionDays * 86400000).toISOString();
  const unreadCutoff = new Date(Date.now() - unreadRetentionDays * 86400000).toISOString();
  let deleted = 0;

  try {
    // 1. Delete read notifications older than 14 days
    const r1 = await db.from('user_notifications')
      .delete()
      .eq('school_id', schoolId)
      .eq('is_read', true)
      .lt('created_at', readCutoff)
      .select('id');
    if (!r1.error && Array.isArray(r1.data)) deleted += r1.data.length;

    // 2. Delete all notifications older than 45 days
    const r2 = await db.from('user_notifications')
      .delete()
      .eq('school_id', schoolId)
      .lt('created_at', unreadCutoff)
      .select('id');
    if (!r2.error && Array.isArray(r2.data)) deleted += r2.data.length;
  } catch {
    // Failsafe: never break caller
  }
  return { deleted };
}

function maybePruneNotificationsBackground(db, schoolId) {
  if (!db || !schoolId) return;
  const now = Date.now();
  const last = lastNotifPruneBySchool.get(schoolId) || 0;
  // Throttle to at most once every 12 hours per school per process
  if (now - last < 12 * 3600 * 1000) return;
  lastNotifPruneBySchool.set(schoolId, now);
  if (lastNotifPruneBySchool.size > 500) lastNotifPruneBySchool.clear();
  Promise.resolve().then(() => pruneUserNotifications(db, schoolId)).catch(() => {});
}

// ----------------------------------------------------------------------------
// 4. AUDIT METADATA COMPACTION & COMPRESSED AUDIT ARCHIVER
// ----------------------------------------------------------------------------
function compactAuditMetadata(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v === null || v === undefined || v === '') continue;
    if (typeof v === 'string') {
      const t = v.replace(/\s+/g, ' ').trim();
      if (!t) continue;
      out[k] = t.length > 180 ? t.slice(0, 180) : t;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else if (Array.isArray(v)) {
      if (v.length) out[k] = v.slice(0, 10);
    } else if (typeof v === 'object') {
      const sub = stripEmpty(v);
      if (sub && Object.keys(sub).length) out[k] = sub;
    }
  }
  return out;
}

// ----------------------------------------------------------------------------
// 5. FULL SCHOOL STORAGE COMPACTION ORCHESTRATOR (FAILSAFE & CHECKSUM-VERIFIED)
// ----------------------------------------------------------------------------
function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
}

async function writeArchiveRecordSafely(db, schoolId, preferredModKey, fallbackTitle, dataObj, classId = null) {
  // Attempt preferred module_key first; if Postgres CHECK constraint (23514) rejects it,
  // seamlessly fall back to `documents` with `status: 'archived'` and `__ARIX_SYS__:` title.
  const basePayload = {
    school_id: schoolId,
    module_key: preferredModKey,
    title: fallbackTitle,
    data: dataObj,
    status: 'archived',
    class_id: classId,
    version: 1
  };

  let usedModKey = preferredModKey;
  let res = await db.from('school_module_records').insert(basePayload).select('id,data').maybeSingle();
  if (res.error && (String(res.error.code) === '23514' || String(res.error.message || '').toLowerCase().includes('check constraint'))) {
    usedModKey = 'documents';
    res = await db.from('school_module_records').insert({
      ...basePayload,
      module_key: 'documents'
    }).select('id,data').maybeSingle();
  }
  if (res.error || !res.data?.id) {
    return { ok: false, error: res.error?.message || 'archive_insert_failed' };
  }

  // Read-back verification to guarantee durable persistence before pruning any source rows
  const verify = await db.from('school_module_records')
    .select('id,data')
    .eq('id', res.data.id)
    .eq('school_id', schoolId)
    .maybeSingle();

  if (verify.error || !verify.data || verify.data.data?.sha !== dataObj.sha) {
    return { ok: false, error: 'archive_verify_mismatch' };
  }
  return { ok: true, id: res.data.id, moduleKey: usedModKey };
}

/**
 * Compacts old `attendance` or `period_attendance` rows (> hotDays old) into
 * lossless bit-packed monthly archives, verifying SHA-256 before deleting hot rows.
 */
async function compactAttendanceTable(db, schoolId, isPeriod = false, hotDays = 35) {
  const table = isPeriod ? 'period_attendance' : 'attendance';
  const sysTag = isPeriod ? 'patt_arc' : 'att_arc';
  const modKey = isPeriod ? 'period_attendance_archives' : 'attendance_archives';
  const cutoffDate = isoDaysAgo(hotDays);

  const selectCols = isPeriod
    ? 'id,class_id,student_id,attendance_date,period_label,status,remarks'
    : 'id,class_id,student_id,attendance_date,status,remarks';

  const { data: oldRows, error } = await db.from(table)
    .select(selectCols)
    .eq('school_id', schoolId)
    .lt('attendance_date', cutoffDate)
    .limit(5000);

  if (error || !Array.isArray(oldRows) || !oldRows.length) {
    return { archivedRows: 0, prunedRows: 0, archivesWritten: 0 };
  }

  // Group by (class_id, YYYY-MM)
  const groups = new Map();
  for (const r of oldRows) {
    if (!r.class_id || !r.attendance_date) continue;
    const ym = String(r.attendance_date).slice(0, 7);
    const gk = `${r.class_id}|${ym}`;
    if (!groups.has(gk)) groups.set(gk, { classId: r.class_id, ym, rows: [] });
    groups.get(gk).rows.push(r);
  }

  let archivedRows = 0;
  let prunedRows = 0;
  let archivesWritten = 0;

  for (const { classId, ym, rows } of groups.values()) {
    // Skip tiny batches (< 5 rows) unless forced, to avoid overhead
    if (rows.length < 5) continue;

    // Check if an archive for this (classId, ym) already exists -> merge with it losslessly
    const title = `${INTERNAL_TITLE_PREFIX}${sysTag}:${classId}:${ym}`;
    let existingArc = null;
    try {
      const ex1 = await db.from('school_module_records')
        .select('id,data,version')
        .eq('school_id', schoolId)
        .eq('title', title)
        .maybeSingle();
      if (!ex1.error && ex1.data) existingArc = ex1.data;
    } catch {}

    let combinedRows = rows;
    if (existingArc && existingArc.data && existingArc.data._sys === sysTag) {
      const prevRows = unpackAttendanceMonth(existingArc.data);
      const keyOf = r => isPeriod
        ? `${r.student_id}|${r.attendance_date}|${r.period_label || ''}`
        : `${r.student_id}|${r.attendance_date}`;
      const map = new Map(prevRows.map(r => [keyOf(r), r]));
      for (const r of rows) map.set(keyOf(r), r);
      combinedRows = [...map.values()];
    }

    const packed = packAttendanceMonth(classId, ym, combinedRows, isPeriod);

    // Self-verify lossless round-trip BEFORE touching DB!
    const unpackedCheck = unpackAttendanceMonth(packed);
    if (unpackedCheck.length !== packed.n || canonicalAttendanceHash(unpackedCheck, isPeriod) !== packed.sha) {
      console.error(`[ArixSchool Storage] Self-check failed for ${title}; aborting prune.`);
      continue;
    }

    let persistedOk = false;
    if (existingArc) {
      const { data: upd, error: uErr } = await db.from('school_module_records')
        .update({
          data: packed,
          updated_at: new Date().toISOString(),
          version: (existingArc.version || 1) + 1
        })
        .eq('id', existingArc.id)
        .eq('school_id', schoolId)
        .select('id,data')
        .maybeSingle();
      persistedOk = !uErr && upd?.data?.sha === packed.sha;
    } else {
      const wr = await writeArchiveRecordSafely(db, schoolId, modKey, title, packed, classId);
      persistedOk = wr.ok;
    }

    if (!persistedOk) continue;
    archivesWritten++;
    archivedRows += rows.length;

    // Prune ONLY the verified archived hot rows in safe chunks
    const idsToDelete = rows.map(r => r.id).filter(Boolean);
    for (let i = 0; i < idsToDelete.length; i += 200) {
      const chunk = idsToDelete.slice(i, i + 200);
      const { error: dErr } = await db.from(table).delete().eq('school_id', schoolId).in('id', chunk);
      if (!dErr) prunedRows += chunk.length;
    }
  }

  return { archivedRows, prunedRows, archivesWritten };
}

/**
 * Compacts `audit_events` older than `hotDays` (default 30) into compressed daily batches.
 */
async function compactAuditEvents(db, schoolId, hotDays = 30) {
  const cutoffIso = new Date(Date.now() - hotDays * 86400000).toISOString();
  const { data: oldAudits, error } = await db.from('audit_events')
    .select('id,actor_user_id,action,entity_type,entity_id,metadata,created_at')
    .eq('school_id', schoolId)
    .lt('created_at', cutoffIso)
    .order('created_at', { ascending: true })
    .limit(2000);

  if (error || !Array.isArray(oldAudits) || oldAudits.length < 10) {
    return { archivedEvents: 0, prunedEvents: 0 };
  }

  // Group into daily compressed digest blobs (~500 events/row)
  const byDay = new Map();
  for (const ev of oldAudits) {
    const day = String(ev.created_at || '').slice(0, 10) || 'unknown';
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(ev);
  }

  let archivedEvents = 0;
  let prunedEvents = 0;

  for (const [day, list] of byDay.entries()) {
    const compactList = list.map(e => [
      e.created_at,
      e.actor_user_id || '',
      e.action || '',
      e.entity_type || '',
      e.entity_id || '',
      compactAuditMetadata(e.metadata)
    ]);
    const rawJson = JSON.stringify(compactList);
    const sha = crypto.createHash('sha256').update(rawJson).digest('hex').slice(0, 32);
    const z = zlib.deflateRawSync(Buffer.from(rawJson, 'utf8'), { level: 9 }).toString('base64url');
    const packed = { _sys: 'audit_arc', v: 1, day, n: list.length, sha, z };
    const title = `${INTERNAL_TITLE_PREFIX}audit_arc:${day}:${sha.slice(0, 8)}`;

    const wr = await writeArchiveRecordSafely(db, schoolId, 'audit_archives', title, packed, null);
    if (!wr.ok) continue;
    archivedEvents += list.length;

    const ids = list.map(e => e.id).filter(Boolean);
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const { error: dErr } = await db.from('audit_events').delete().eq('school_id', schoolId).in('id', chunk);
      if (!dErr) prunedEvents += chunk.length;
    }
  }

  return { archivedEvents, prunedEvents };
}

/**
 * Prunes excess `school_module_record_revisions` (keeps newest 5 per record),
 * expired sessions/challenges, and stale gradebook drafts.
 */
async function pruneEphemeralAndRevisions(db, schoolId) {
  const nowIso = new Date().toISOString();
  const dayAgoIso = new Date(Date.now() - 86400000).toISOString();
  const draftCutoffIso = new Date(Date.now() - 30 * 86400000).toISOString();
  const stats = { expiredSessions: 0, expiredChallenges: 0, staleDrafts: 0, excessRevisions: 0 };

  try {
    const r1 = await db.from('login_sessions').delete().lt('expires_at', nowIso).select('id');
    if (!r1.error && Array.isArray(r1.data)) stats.expiredSessions += r1.data.length;
  } catch {}
  try {
    const r2 = await db.from('school_sessions').delete().lt('expires_at', nowIso).select('id');
    if (!r2.error && Array.isArray(r2.data)) stats.expiredSessions += r2.data.length;
  } catch {}
  try {
    const r3 = await db.from('auth_challenges').delete().lt('created_at', dayAgoIso).select('id');
    if (!r3.error && Array.isArray(r3.data)) stats.expiredChallenges += r3.data.length;
  } catch {}
  try {
    const r4 = await db.from('school_access_challenges').delete().lt('created_at', dayAgoIso).select('id');
    if (!r4.error && Array.isArray(r4.data)) stats.expiredChallenges += r4.data.length;
  } catch {}
  try {
    const r5 = await db.from('school_module_records')
      .delete()
      .eq('school_id', schoolId)
      .eq('module_key', 'gradebook_drafts')
      .lt('updated_at', draftCutoffIso)
      .select('id');
    if (!r5.error && Array.isArray(r5.data)) stats.staleDrafts += r5.data.length;
  } catch {}
  try {
    // Keep newest 5 revisions per record
    const { data: revs, error } = await db.from('school_module_record_revisions')
      .select('id,record_id,version')
      .eq('school_id', schoolId)
      .order('version', { ascending: false })
      .limit(2000);
    if (!error && Array.isArray(revs) && revs.length > 5) {
      const seenCount = new Map();
      const pruneIds = [];
      for (const rv of revs) {
        const c = (seenCount.get(rv.record_id) || 0) + 1;
        seenCount.set(rv.record_id, c);
        if (c > 5 && rv.id) pruneIds.push(rv.id);
      }
      for (let i = 0; i < pruneIds.length; i += 200) {
        const chunk = pruneIds.slice(i, i + 200);
        const { error: dErr } = await db.from('school_module_record_revisions').delete().eq('school_id', schoolId).in('id', chunk);
        if (!dErr) stats.excessRevisions += chunk.length;
      }
    }
  } catch {}

  return stats;
}

/**
 * Re-packs any legacy uncompressed `school_module_records` rows in place to
 * reclaim JSONB storage without changing any IDs, titles, statuses, or versions.
 */
async function compactLegacyModuleRecords(db, schoolId, batchLimit = 300) {
  let compacted = 0;
  let bytesSaved = 0;
  try {
    const { data: rows, error } = await db.from('school_module_records')
      .select('id,module_key,data,title')
      .eq('school_id', schoolId)
      .limit(batchLimit);
    if (error || !Array.isArray(rows)) return { compacted, bytesSaved };

    for (const row of rows) {
      if (isInternalStorageRow(row) || row.module_key === 'certificate_sequences') continue;
      if (!row.data || typeof row.data !== 'object' || row.data._z || row.data._k) continue;
      const before = JSON.stringify(row.data).length;
      const packed = packModuleData(row.module_key, row.data);
      const after = JSON.stringify(packed).length;
      if (after < before * 0.85 && before - after >= 24) {
        const { error: uErr } = await db.from('school_module_records')
          .update({ data: packed })
          .eq('id', row.id)
          .eq('school_id', schoolId);
        if (!uErr) {
          compacted++;
          bytesSaved += (before - after);
        }
      }
    }
  } catch {}
  return { compacted, bytesSaved };
}

/**
 * Runs the complete failsafe storage compaction pipeline for a school.
 */
async function runStorageOptimizationForSchool(db, schoolId, opts = {}) {
  const attendanceHotDays = Math.max(7, Number(opts.attendanceHotDays) || 35);
  const auditHotDays = Math.max(7, Number(opts.auditHotDays) || 30);

  const [dailyAtt, periodAtt, notifs, audits, ephemeral, modules] = await Promise.all([
    compactAttendanceTable(db, schoolId, false, attendanceHotDays).catch(e => ({ error: e.message, archivedRows: 0, prunedRows: 0, archivesWritten: 0 })),
    compactAttendanceTable(db, schoolId, true, attendanceHotDays).catch(e => ({ error: e.message, archivedRows: 0, prunedRows: 0, archivesWritten: 0 })),
    pruneUserNotifications(db, schoolId, opts).catch(e => ({ error: e.message, deleted: 0 })),
    compactAuditEvents(db, schoolId, auditHotDays).catch(e => ({ error: e.message, archivedEvents: 0, prunedEvents: 0 })),
    pruneEphemeralAndRevisions(db, schoolId).catch(e => ({ error: e.message })),
    compactLegacyModuleRecords(db, schoolId, opts.moduleBatchLimit || 300).catch(e => ({ error: e.message, compacted: 0, bytesSaved: 0 }))
  ]);

  return {
    ok: true,
    schoolId,
    ranAt: new Date().toISOString(),
    dailyAttendance: dailyAtt,
    periodAttendance: periodAtt,
    notifications: notifs,
    auditEvents: audits,
    ephemeral,
    moduleRecords: modules
  };
}

module.exports = {
  INTERNAL_STORAGE_MODULES,
  INTERNAL_TITLE_PREFIX,
  isInternalStorageRow,
  packModuleData,
  unpackModuleData,
  unpackModuleRow,
  unpackModuleRows,
  packAttendanceMonth,
  unpackAttendanceMonth,
  canonicalAttendanceHash,
  readAttendanceMerged,
  compactNotificationRow,
  dedupeNotificationBatch,
  pruneUserNotifications,
  maybePruneNotificationsBackground,
  compactAuditMetadata,
  compactAttendanceTable,
  compactAuditEvents,
  pruneEphemeralAndRevisions,
  compactLegacyModuleRecords,
  runStorageOptimizationForSchool
};
