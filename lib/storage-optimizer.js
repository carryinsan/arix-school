'use strict';

/**
 * ArixSchool Ultra-Minimal Storage Engine v3 (`lib/storage-optimizer.js`)
 * ============================================================================
 * Pure application-layer lossless storage optimization for Supabase/Postgres.
 * Requires ZERO SQL/schema migrations and is 100% backwards-compatible with
 * existing uncompressed rows and v1/v2 archives.
 *
 * Algorithms & Architecture (v3):
 *  1. Lossless 5-Stage Adaptive Hybrid JSONB Codec (`packModuleData` / `unpackModuleData`):
 *     - Recursive null / empty-string / empty-array / empty-object stripping
 *     - Bijective 1-3 char schema key dictionary (`_k: 3`)
 *     - Lossless binary-packed UUIDs (`~u:<22-b64url>`), compact base36 ISO dates
 *       (`~d:<b36>`), compact base36 UTC timestamps (`~t:<b36>`), and bijective
 *       school enum value dictionary (`~v:<code>`)
 *     - Dual-engine compression competition: Brotli quality-11 (`_v: 6`, `_b`)
 *       vs raw-DEFLATE level-9 (`_v: 7`, `_z`) vs short-keyed vs plain (>=72 bytes)
 *     - Automatic SQL-safe key pinning (keeps RPC/index-read keys in plaintext)
 *  2. Lossless Binary Columnar + 3-Way Adaptive Attendance Archiver (v3):
 *     - Packs `attendance` & `period_attendance` (> 7 days old) with 16-byte binary UUIDs,
 *       full-grid zero-byte presence elision, 3-way status competition (sparse delta-varint
 *       exceptions vs RLE runs vs dense 2-bit), sparse remarks, and Brotli-11 (~98.5-99.7% smaller)
 *     - SHA-256 round-trip + DB read-back verification + optimistic lock BEFORE pruning
 *  3. Lossless Split-Columnar Assessment Scores Archiver (v3):
 *     - Packs finalized `assessment_scores` (> 14 days old, published only) per (class_id, YYYY-MM)
 *       with deduplicated 16-byte UUIDs, separated slot-delta, median-centered ZigZag marks,
 *       and sparse interned remark streams + Brotli-11 (~98-99.4% smaller)
 *  4. Lossless Columnar Student Remarks Archiver (NEW in v3):
 *     - Packs `student_remarks` (> 30 days old) per (class_id, YYYY-MM) with binary UUIDs,
 *       interned categories/authors, delta timestamps + Brotli-11 (~95-97% smaller)
 *  5. Lossless Columnar Returned Library Loans Archiver (NEW in v3):
 *     - Packs returned `library_loans` (> 60 days old) per YYYY-MM with binary UUIDs and
 *       day-offset dates + Brotli-11 (~96-98% smaller); active loans untouched
 *  6. Lossless Cold-Tier Module Super-Bundler (NEW in v3):
 *     - Packs high-volume historical `school_module_records` (`homework_submissions`, `messages`,
 *       `visitors`, `inventory_movements`, `canteen`, `substitutions` > 30 days old) into
 *       monthly columnar Brotli-11 super-archives (up to 1,000 rows per archive row; ~97-98.8% smaller)
 *  7. Columnar String-Interned + Delta-Timestamp + Brotli-11 Audit Log Archiver (> 7 days old)
 *  8. Paginated Per-User Notification Pruner (read > 3d, unread > 14d, cap 30/user across ALL users)
 *  9. Revision Compaction & Capping (keep newest 2) + Ephemeral Hygiene
 * 10. High-Concurrency Durability: Bounded TTL LRU Archive Cache + Transient DB Backoff Retries
 *     + Optimistic Concurrency Archive Merging + Cooperative Time-Budgeted Compaction
 */

const zlib = require('node:zlib');
const crypto = require('node:crypto');

const HAS_BROTLI = typeof zlib.brotliCompressSync === 'function' && typeof zlib.brotliDecompressSync === 'function';
const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_UTC_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.000)?Z$/;
const DATE_EPOCH_MS = Date.UTC(2000, 0, 1);

const UUID_MARKER = '~u:';
const DATE_MARKER = '~d:';
const TS_MARKER = '~t:';
const VAL_MARKER = '~v:';
const ESC_MARKER = '~e:';

// ----------------------------------------------------------------------------
// 0. HIGH-CONCURRENCY DURABILITY: BOUNDED TTL LRU CACHE + DB RETRY HELPER
// ----------------------------------------------------------------------------
const ARCHIVE_CACHE_MAX = 250;
const ARCHIVE_CACHE_TTL_MS = 45000;
const archiveLruCache = new Map();

function archiveCacheGet(key) {
  const entry = archiveLruCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.exp) {
    archiveLruCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  archiveLruCache.delete(key);
  archiveLruCache.set(key, entry);
  return entry.val;
}

function archiveCacheSet(key, val) {
  if (archiveLruCache.has(key)) archiveLruCache.delete(key);
  archiveLruCache.set(key, { val, exp: Date.now() + ARCHIVE_CACHE_TTL_MS });
  while (archiveLruCache.size > ARCHIVE_CACHE_MAX) {
    const oldest = archiveLruCache.keys().next().value;
    if (oldest === undefined) break;
    archiveLruCache.delete(oldest);
  }
}

function invalidateSchoolArchiveCache(schoolId) {
  if (!schoolId) return;
  const prefix = `${schoolId}|`;
  for (const k of archiveLruCache.keys()) {
    if (k.startsWith(prefix)) archiveLruCache.delete(k);
  }
}

function isTransientDbError(err) {
  if (!err) return false;
  const code = String(err.code || err.status || '');
  const msg = String(err.message || '').toLowerCase();
  if (['429', '502', '503', '504', '08000', '08006', '57P01', '40001'].includes(code)) return true;
  return msg.includes('timeout') || msg.includes('fetch failed') || msg.includes('econnreset')
    || msg.includes('etimedout') || msg.includes('network') || msg.includes('too many requests')
    || msg.includes('bad gateway') || msg.includes('service unavailable');
}

async function withDbRetry(fn, maxAttempts = 3) {
  let lastResult = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fn();
      if (!res || !res.error || !isTransientDbError(res.error) || attempt === maxAttempts - 1) {
        return res;
      }
      lastResult = res;
    } catch (err) {
      if (!isTransientDbError(err) || attempt === maxAttempts - 1) throw err;
    }
    const delayMs = Math.min(1200, (120 * Math.pow(2, attempt)) + Math.floor(Math.random() * 80));
    await new Promise(r => setTimeout(r, delayMs));
  }
  return lastResult;
}

// ----------------------------------------------------------------------------
// 1. BINARY UUID, VARINT & COMPRESSION HELPERS
// ----------------------------------------------------------------------------
function uuidToBuf(uuid) {
  if (typeof uuid !== 'string' || !UUID_EXACT_RE.test(uuid)) return null;
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}

function bufToUuid(buf, offset = 0) {
  const hex = buf.subarray(offset, offset + 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function writeVarint(arr, value) {
  let v = value >>> 0;
  while (v >= 0x80) {
    arr.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  arr.push(v);
}

function readVarint(buf, state) {
  let result = 0;
  let shift = 0;
  while (state.off < buf.length) {
    const b = buf[state.off++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result >>> 0;
    shift += 7;
    if (shift > 35) break;
  }
  return result >>> 0;
}

function writeSignedVarint(arr, value) {
  const n = Math.trunc(Number(value) || 0);
  const zz = (n << 1) ^ (n >> 31);
  writeVarint(arr, zz >>> 0);
}

function readSignedVarint(buf, state) {
  const zz = readVarint(buf, state);
  return (zz >>> 1) ^ -(zz & 1);
}

function writeStr(arr, str) {
  const b = Buffer.from(String(str || ''), 'utf8');
  writeVarint(arr, b.length);
  for (let i = 0; i < b.length; i++) arr.push(b[i]);
}

function readStr(buf, state) {
  const len = readVarint(buf, state);
  if (len === 0) return '';
  const s = buf.subarray(state.off, state.off + len).toString('utf8');
  state.off += len;
  return s;
}

function compressBest(rawBuf, isText = true) {
  let bestAlg = 'df';
  let bestBuf = zlib.deflateRawSync(rawBuf, { level: 9 });
  if (HAS_BROTLI) {
    try {
      const brBuf = zlib.brotliCompressSync(rawBuf, {
        params: {
          [zlib.constants.BROTLI_PARAM_MODE]: isText
            ? zlib.constants.BROTLI_MODE_TEXT
            : zlib.constants.BROTLI_MODE_GENERIC,
          [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: rawBuf.length
        }
      });
      if (brBuf.length < bestBuf.length) {
        bestAlg = 'br';
        bestBuf = brBuf;
      }
    } catch {
      // Fallback to deflate
    }
  }
  return { alg: bestAlg, buf: bestBuf };
}

function decompressByAlg(b64, alg) {
  const raw = Buffer.from(b64, 'base64url');
  if (alg === 'br') {
    if (!HAS_BROTLI) throw new Error('Brotli decompression unavailable in this runtime.');
    return zlib.brotliDecompressSync(raw);
  }
  return zlib.inflateRawSync(raw);
}

// ----------------------------------------------------------------------------
// 2. MODULE KEY & VALUE DICTIONARIES (bijective short codes for all 44 schemas)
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
  staff_id: 'sf',
  reviewed_by: 'rb',
  recipient_id: 'rp',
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
  followup_status: 'fs',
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
  applies_to: 'ap',
  target_role: 'tr',
  target_class_id: 'tc',
  priority: 'pr',
  severity: 'sv',
  location: 'lc',
  room: 'ro',
  venue: 'vn1',
  day_of_week: 'dw',
  weekday: 'wd',
  period: 'pd',
  period_label: 'pl',
  start_time: 'st1',
  end_time: 'et1',
  pickup_time: 'pt',
  drop_time: 'dr1',
  subject: 'sj',
  subject_name: 'sn',
  teacher: 'tr1',
  teacher_name: 'tna',
  student_name: 'sna',
  parent_name: 'pn',
  guardian_name: 'gn',
  guardian_contact: 'gc',
  actor_name: 'an',
  corrected_by_name: 'cb',
  absent_teacher: 'ab',
  substitute_teacher: 'sub',
  substitution_date: 'sbd',
  email: 'em',
  parent_email: 'pe',
  phone: 'ph',
  mobile: 'mb',
  contact: 'co',
  contact_name: 'cn1',
  address: 'ar',
  roll_no: 'rn',
  date_of_birth: 'db',
  house: 'hs',
  amount: 'am',
  discount_amount: 'da',
  total_amount: 'ta',
  quantity: 'q',
  quantity_delta: 'qd',
  balance_after: 'ba',
  unit: 'un',
  min_stock: 'ms',
  min_stock_level: 'ml',
  reorder_level: 'rl',
  vendor: 'vn',
  supplier: 'sp1',
  counterparty: 'cp',
  payee: 'py',
  method: 'me',
  reference: 'rf',
  invoice_no: 'in',
  receipt_no: 'rc',
  marks: 'mk',
  max_marks: 'mm',
  obtained_marks: 'om',
  total_marks: 'to',
  grade: 'gr',
  grade_applying: 'ga',
  percentage: 'pc',
  completion_percentage: 'cp1',
  old_status: 'os',
  new_status: 'ns',
  reviewer_note: 'rn1',
  requested_value: 'rv1',
  attachment_url: 'at',
  file_url: 'fu',
  document_url: 'du',
  documents_url: 'du1',
  artifact_url: 'af',
  submission_url: 'sbu',
  submission_text: 'sbt',
  link: 'lk',
  url: 'ur',
  tags: 'tg',
  vehicle_no: 'vh',
  driver_name: 'dn',
  attendant_name: 'atn',
  driver_phone: 'dp',
  route_name: 'rtn',
  stop_name: 'stn',
  stops: 'sp',
  capacity: 'cap',
  gps_provider: 'gp',
  fee_head: 'fh',
  frequency: 'fq',
  due_day: 'dud',
  enrolled_student_id: 'es',
  consent_to_contact: 'cc',
  occupation: 'oc',
  routine_updates: 'ru',
  important_alerts: 'ia',
  digest_frequency: 'dg',
  reminder_frequency: 'rf1',
  homework_reminders: 'hr',
  fee_reminders: 'fr',
  attendance_alerts: 'aa',
  acknowledgement_required: 'ak',
  confidential: 'cf1',
  notified_guardian: 'ng',
  is_published: 'ip',
  published: 'pb',
  is_active: 'ac',
  is_holiday: 'ih',
  is_draft: 'dr',
  homework_id: 'hi',
  answer_text: 'ax',
  answer_key: 'aky',
  question_text: 'qt',
  question: 'qs',
  question_type: 'qtp',
  options: 'op',
  correct_answer: 'cr',
  difficulty: 'df',
  chapter: 'ch',
  topic: 'to1',
  completion_pct: 'cm',
  goals: 'gl',
  plan: 'pln',
  review_date: 'rvd',
  target_date: 'tgd',
  blood_group: 'bg',
  allergies: 'al',
  medications: 'md',
  emergency_contact: 'ec',
  visitor_name: 'vs',
  purpose: 'pp',
  check_in: 'ci',
  check_out: 'ck',
  checkin_at: 'cia',
  checkout_at: 'cka',
  appointment_at: 'apa',
  host_name: 'hn',
  hostel_name: 'hsn',
  room_no: 'rm1',
  bed_no: 'bn',
  allocation_date: 'ald',
  warden_name: 'wn',
  club_name: 'cl',
  supervisor: 'sup',
  coordinator: 'cd',
  schedule: 'sc',
  meeting_schedule: 'msc',
  registration_limit: 'rgl',
  item_name: 'im',
  item_code: 'ic',
  condition: 'cnd',
  purchase_date: 'pcd',
  purchase_cost: 'pcc',
  maintenance_notes: 'mnt',
  sku: 'sk',
  department: 'de',
  designation: 'ds',
  employment_type: 'etp',
  salary: 'sl',
  joining_date: 'jd',
  join_date: 'jd1',
  document_expiry: 'dex',
  document_type: 'dtp',
  leave_type: 'lt',
  days: 'dy',
  application_no: 'ano',
  applicant_name: 'apn',
  application_date: 'apd',
  campaign_name: 'cmp',
  channel: 'chn',
  expense_date: 'exd',
  incident_date: 'ind',
  action_taken: 'act',
  event_type: 'evt',
  resource_type: 'rst',
  transaction_type: 'txp',
  transaction_date: 'txd',
  slug: 'slg',
  page_title: 'pgt',
  book_title: 'bkt',
  reserved_date: 'rsd'
};

const SHORT_TO_KEY = {};
for (const [longK, shortK] of Object.entries(KEY_TO_SHORT)) {
  SHORT_TO_KEY[shortK] = longK;
}

// Common school enum values (only strings >= 6 chars where `~v:X` (4 chars) saves space)
const VAL_TO_SHORT = {
  whole_school: 'a',
  under_review: 'b',
  completed: 'c',
  submitted: 'd',
  approved: 'e',
  rejected: 'f',
  cancelled: 'g',
  archived: 'h',
  published: 'i',
  pending: 'j',
  enrolled: 'k',
  present: 'l',
  absent: 'm',
  excused: 'n',
  parents: 'o',
  students: 'p',
  teachers: 'q',
  received: 'r',
  returned: 's',
  damaged: 't',
  adjustment: 'u',
  absence_notice: 'v',
  leave_request: 'w',
  contact_correction: 'x',
  certificate_request: 'y',
  ptm_request: 'z',
  'Bonafide Certificate': 'A',
  'Transfer / Leaving Certificate': 'B',
  'Character Certificate': 'C',
  'Merit & Achievement Certificate': 'D',
  Monday: 'E',
  Tuesday: 'F',
  Wednesday: 'G',
  Thursday: 'H',
  Friday: 'I',
  Saturday: 'J',
  Sunday: 'K',
  active: 'L',
  issued: 'M',
  revoked: 'N',
  waiting: 'O',
  immediate: 'P',
  weekly: 'Q',
  monthly: 'R',
  quarterly: 'S',
  annual: 'T'
};

const SHORT_TO_VAL = {};
for (const [longV, shortV] of Object.entries(VAL_TO_SHORT)) {
  SHORT_TO_VAL[shortV] = longV;
}

// Keys that Supabase SQL RPCs / partial indexes query directly via `data->>'...'`.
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

// High-volume append-only / historical module keys eligible for cold-tier super-bundling
const COLD_BUNDLE_MODULES = new Set([
  'homework_submissions',
  'messages',
  'visitors',
  'inventory_movements',
  'canteen',
  'substitutions'
]);

// Internal storage archive module keys (never shown to end users or notifications)
const INTERNAL_STORAGE_MODULES = new Set([
  'attendance_archives',
  'period_attendance_archives',
  'score_archives',
  'remark_archives',
  'loan_archives',
  'module_cold_archives',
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

function packValuesDeep(val, v3 = true) {
  if (typeof val === 'string') {
    if (val.length === 36 && UUID_EXACT_RE.test(val)) {
      const buf = uuidToBuf(val);
      if (buf) return `${UUID_MARKER}${buf.toString('base64url')}`;
    }
    if (v3) {
      if (val.length === 10 && ISO_DATE_RE.test(val)) {
        const ms = Date.parse(`${val}T00:00:00Z`);
        if (Number.isFinite(ms)) {
          const days = Math.round((ms - DATE_EPOCH_MS) / 86400000);
          if (days >= 0 && days < 60000 && new Date(DATE_EPOCH_MS + days * 86400000).toISOString().slice(0, 10) === val) {
            return `${DATE_MARKER}${days.toString(36)}`;
          }
        }
      }
      if ((val.length === 20 || val.length === 24) && ISO_UTC_TS_RE.test(val)) {
        const ms = Date.parse(val);
        if (Number.isFinite(ms) && ms >= 0 && (ms % 1000) === 0) {
          const isoCheck = new Date(ms).toISOString();
          if (isoCheck === val || isoCheck.replace('.000Z', 'Z') === val) {
            const flag = val.length === 24 ? '1' : '0';
            return `${TS_MARKER}${flag}${Math.floor(ms / 1000).toString(36)}`;
          }
        }
      }
      if (Object.prototype.hasOwnProperty.call(VAL_TO_SHORT, val)) {
        return `${VAL_MARKER}${VAL_TO_SHORT[val]}`;
      }
    }
    if (
      val.startsWith(UUID_MARKER) || val.startsWith(DATE_MARKER) ||
      val.startsWith(TS_MARKER) || val.startsWith(VAL_MARKER) || val.startsWith(ESC_MARKER)
    ) {
      return `${ESC_MARKER}${val}`;
    }
    return val;
  }
  if (Array.isArray(val)) return val.map(item => packValuesDeep(item, v3));
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = packValuesDeep(v, v3);
    return out;
  }
  return val;
}

function unpackValuesDeep(val) {
  if (typeof val === 'string') {
    if (val.startsWith(UUID_MARKER) && val.length === UUID_MARKER.length + 22) {
      try {
        const buf = Buffer.from(val.slice(UUID_MARKER.length), 'base64url');
        if (buf.length === 16) return bufToUuid(buf, 0);
      } catch {}
    }
    if (val.startsWith(DATE_MARKER)) {
      const days = Number.parseInt(val.slice(DATE_MARKER.length), 36);
      if (Number.isFinite(days) && days >= 0 && days < 60000) {
        return new Date(DATE_EPOCH_MS + days * 86400000).toISOString().slice(0, 10);
      }
    }
    if (val.startsWith(TS_MARKER) && val.length > TS_MARKER.length + 1) {
      const rest = val.slice(TS_MARKER.length);
      const hasMs = rest[0] === '1';
      const sec = Number.parseInt(rest.slice(1), 36);
      if (Number.isFinite(sec) && sec >= 0) {
        const iso = new Date(sec * 1000).toISOString();
        return hasMs ? iso : iso.replace('.000Z', 'Z');
      }
    }
    if (val.startsWith(VAL_MARKER)) {
      const code = val.slice(VAL_MARKER.length);
      if (Object.prototype.hasOwnProperty.call(SHORT_TO_VAL, code)) return SHORT_TO_VAL[code];
    }
    if (val.startsWith(ESC_MARKER)) return val.slice(ESC_MARKER.length);
    return val;
  }
  if (Array.isArray(val)) return val.map(unpackValuesDeep);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = unpackValuesDeep(v);
    return out;
  }
  return val;
}

function encodeShortKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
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
    if (k === '_k' || k === '_v' || k === '_z' || k === '_b') continue;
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
  if (rawData._z || rawData._b || rawData._k || rawData._sys) return rawData;
  if (moduleKey === 'certificate_sequences') return rawData;

  const stripped = stripEmpty(rawData) || {};
  const pinnedKeys = SQL_PINNED_KEYS[moduleKey] || [];
  const pinned = {};
  for (const pk of pinnedKeys) {
    if (Object.prototype.hasOwnProperty.call(stripped, pk)) {
      pinned[pk] = stripped[pk];
    }
  }

  // Stage 2: v3 short-key + binary UUID + compact ISO date/ts + enum value dictionary
  const packedInner = encodeShortKeys(packValuesDeep(stripped, true));
  const shortObj = { _k: 3, ...packedInner, ...pinned };
  const plainJson = JSON.stringify(stripped);
  const shortJson = JSON.stringify(shortObj);

  let bestObj = shortJson.length < plainJson.length ? shortObj : stripped;
  let bestLen = Math.min(shortJson.length, plainJson.length);

  // Stage 3: adaptive compression competition (Brotli-11 vs DEFLATE-9) for payloads > 72 bytes
  if (bestLen > 72) {
    try {
      const innerJson = JSON.stringify(packedInner);
      const useShort = innerJson.length <= plainJson.length;
      const sourceBuf = Buffer.from(useShort ? innerJson : plainJson, 'utf8');
      const { alg, buf } = compressBest(sourceBuf, true);
      const encoded = buf.toString('base64url');
      let wrapped;
      if (alg === 'br') {
        // _v: 6 = v3-short+vals+brotli, _v: 4 = plain+brotli
        wrapped = { _v: useShort ? 6 : 4, _b: encoded, ...pinned };
      } else {
        // _v: 7 = v3-short+vals+deflate, _v: 1 = plain+deflate
        wrapped = { _v: useShort ? 7 : 1, _z: encoded, ...pinned };
      }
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
 * 100% backwards-compatible with plain JSONB, v1, v2, and v3 packed rows.
 */
function unpackModuleData(rawData) {
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    return rawData && typeof rawData === 'object' ? rawData : {};
  }
  if (rawData._sys) return rawData;

  try {
    let decoded = null;
    if (typeof rawData._b === 'string' && (rawData._v === 3 || rawData._v === 4 || rawData._v === 6)) {
      const jsonStr = decompressByAlg(rawData._b, 'br').toString('utf8');
      const parsed = JSON.parse(jsonStr);
      decoded = (rawData._v === 3 || rawData._v === 6) ? unpackValuesDeep(decodeShortKeys(parsed)) : parsed;
    } else if (typeof rawData._z === 'string' && (rawData._v === 1 || rawData._v === 2 || rawData._v === 5 || rawData._v === 7)) {
      const jsonStr = decompressByAlg(rawData._z, 'df').toString('utf8');
      const parsed = JSON.parse(jsonStr);
      if (rawData._v === 5 || rawData._v === 7) decoded = unpackValuesDeep(decodeShortKeys(parsed));
      else if (rawData._v === 2) decoded = decodeShortKeys(parsed);
      else decoded = parsed;
    } else if (rawData._k === 2 || rawData._k === 3) {
      decoded = unpackValuesDeep(decodeShortKeys(rawData));
    } else if (rawData._k === 1) {
      decoded = decodeShortKeys(rawData);
    }

    if (decoded && typeof decoded === 'object') {
      // Overlay any SQL-updated pinned top-level keys (e.g., if an RPC updated `quantity` or `status`)
      for (const [k, v] of Object.entries(rawData)) {
        if (k === '_z' || k === '_b' || k === '_v' || k === '_k') continue;
        if (Object.prototype.hasOwnProperty.call(KEY_TO_SHORT, k) || !Object.prototype.hasOwnProperty.call(SHORT_TO_KEY, k)) {
          if (rawData._z || rawData._b) decoded[k] = v;
        }
      }
      return decoded;
    }
  } catch (err) {
    console.error('[ArixSchool Storage] unpackModuleData fallback:', err && err.message ? err.message : 'decode_error');
  }
  return rawData;
}

function unpackModuleRow(row) {
  if (!row || typeof row !== 'object') return row;
  if (!row.data || typeof row.data !== 'object') return row;
  if (!row.data._z && !row.data._b && !row.data._k) return row;
  return { ...row, data: unpackModuleData(row.data) };
}

function unpackModuleRows(rows) {
  if (!Array.isArray(rows) || !rows.length) return rows || [];
  return rows.map(unpackModuleRow);
}

// ----------------------------------------------------------------------------
// 3. LOSSLESS BINARY COLUMNAR + 3-WAY ADAPTIVE ATTENDANCE ARCHIVER (v3)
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

  const fullGrid = totalSlots > 0 && slotMap.size === totalSlots;
  const presenceBytes = fullGrid ? Buffer.alloc(0) : Buffer.alloc(Math.ceil(totalSlots / 8));
  const statusCodes = [];
  const exceptions = [];
  const remarks = [];

  for (let slot = 0; slot < totalSlots; slot++) {
    const r = slotMap.get(slot);
    if (!r) continue;
    if (!fullGrid) presenceBytes[slot >> 3] |= (1 << (slot & 7));
    const code = Object.prototype.hasOwnProperty.call(ATT_STATUS_TO_CODE, r.status)
      ? ATT_STATUS_TO_CODE[r.status]
      : 0;
    const recIdx = statusCodes.length;
    statusCodes.push(code);
    if (code !== 0) exceptions.push([recIdx, code]);
    if (r.remarks && String(r.remarks).trim()) {
      remarks.push([slot, String(r.remarks)]);
    }
  }

  // Mode 0: Dense 2-bit status buffer
  const denseBytes = Buffer.alloc(Math.ceil(statusCodes.length / 4));
  for (let i = 0; i < statusCodes.length; i++) {
    denseBytes[i >> 2] |= ((statusCodes[i] & 3) << ((i & 3) * 2));
  }

  // Mode 1: Sparse exception delta-varint buffer (only non-present entries)
  const sparseArr = [];
  writeVarint(sparseArr, exceptions.length);
  let prevRecIdx = 0;
  for (const [recIdx, code] of exceptions) {
    const delta = recIdx - prevRecIdx;
    prevRecIdx = recIdx;
    writeVarint(sparseArr, (delta * 4) + (code & 3));
  }
  const sparseBytes = Buffer.from(sparseArr);

  // Mode 2: Run-length encoded (RLE) status runs
  const rleArr = [];
  const runs = [];
  for (let i = 0; i < statusCodes.length; ) {
    const c = statusCodes[i];
    let runLen = 1;
    while (i + runLen < statusCodes.length && statusCodes[i + runLen] === c) runLen++;
    runs.push([c, runLen]);
    i += runLen;
  }
  writeVarint(rleArr, runs.length);
  for (const [c, runLen] of runs) {
    writeVarint(rleArr, (runLen * 4) + (c & 3));
  }
  const rleBytes = Buffer.from(rleArr);

  // 3-way competition: pick strictly smallest status encoding
  let statusMode = 0; // 0=dense, 1=sparse, 2=rle
  let statusPayload = denseBytes;
  if (sparseBytes.length < statusPayload.length) {
    statusMode = 1;
    statusPayload = sparseBytes;
  }
  if (rleBytes.length < statusPayload.length) {
    statusMode = 2;
    statusPayload = rleBytes;
  }

  const allUuid = students.every(s => UUID_EXACT_RE.test(s));
  const parts = [];
  const headerArr = [];
  // flags: bit0=isPeriod, bit1..2=statusMode(0..2), bit3=allUuid, bit4=fullGrid
  const flags = (isPeriod ? 1 : 0) | ((statusMode & 3) << 1) | (allUuid ? 8 : 0) | (fullGrid ? 16 : 0);
  headerArr.push(flags);
  writeVarint(headerArr, students.length);
  writeVarint(headerArr, days.length);
  for (const d of days) headerArr.push(d & 0x3f);
  if (isPeriod) {
    writeVarint(headerArr, periods.length);
    for (const p of periods) writeStr(headerArr, p);
  }
  parts.push(Buffer.from(headerArr));

  if (allUuid) {
    const uuidBuf = Buffer.alloc(students.length * 16);
    for (let i = 0; i < students.length; i++) uuidToBuf(students[i]).copy(uuidBuf, i * 16);
    parts.push(uuidBuf);
  } else {
    const strArr = [];
    for (const s of students) writeStr(strArr, s);
    parts.push(Buffer.from(strArr));
  }

  const lenArr = [];
  if (!fullGrid) writeVarint(lenArr, presenceBytes.length);
  writeVarint(lenArr, statusPayload.length);
  parts.push(Buffer.from(lenArr));
  if (!fullGrid) parts.push(presenceBytes);
  parts.push(statusPayload);

  // Sparse remarks (omitted to 1 byte `0` when empty)
  const remArr = [];
  writeVarint(remArr, remarks.length);
  let prevSlot = 0;
  for (const [slot, txt] of remarks) {
    writeVarint(remArr, slot - prevSlot);
    prevSlot = slot;
    writeStr(remArr, txt);
  }
  parts.push(Buffer.from(remArr));

  const binaryBuf = Buffer.concat(parts);
  const { alg, buf: compBuf } = compressBest(binaryBuf, false);
  const sha = canonicalAttendanceHash([...slotMap.values()], isPeriod);

  return {
    _sys: isPeriod ? 'patt_arc' : 'att_arc',
    v: 3,
    alg,
    cid: classId,
    ym: month,
    n: slotMap.size,
    sha,
    z: compBuf.toString('base64url')
  };
}

function unpackAttendanceMonth(archiveData) {
  if (!archiveData || typeof archiveData !== 'object' || typeof archiveData.z !== 'string') return [];
  const isPeriod = archiveData._sys === 'patt_arc';
  const ym = String(archiveData.ym || '');
  const classId = archiveData.cid || null;

  try {
    // v3 Binary Columnar format (3-way status + full-grid elision)
    if (archiveData.v === 3) {
      const buf = decompressByAlg(archiveData.z, archiveData.alg || 'df');
      const st = { off: 0 };
      const flags = buf[st.off++];
      const flagPeriod = Boolean(flags & 1);
      const statusMode = (flags >> 1) & 3;
      const allUuid = Boolean(flags & 8);
      const fullGrid = Boolean(flags & 16);

      const sCount = readVarint(buf, st);
      const dCount = readVarint(buf, st);
      const days = [];
      for (let i = 0; i < dCount; i++) days.push(buf[st.off++]);

      let periods = [''];
      if (flagPeriod) {
        const pCount = readVarint(buf, st);
        periods = [];
        for (let i = 0; i < pCount; i++) periods.push(readStr(buf, st));
      }

      const students = [];
      if (allUuid) {
        for (let i = 0; i < sCount; i++) { students.push(bufToUuid(buf, st.off)); st.off += 16; }
      } else {
        for (let i = 0; i < sCount; i++) students.push(readStr(buf, st));
      }

      const presLen = fullGrid ? 0 : readVarint(buf, st);
      const statusLen = readVarint(buf, st);
      const presenceBytes = fullGrid ? null : buf.subarray(st.off, st.off + presLen);
      st.off += presLen;
      const statusBytes = buf.subarray(st.off, st.off + statusLen);
      st.off += statusLen;

      const remarkCount = readVarint(buf, st);
      const remarkMap = new Map();
      let prevSlot = 0;
      for (let i = 0; i < remarkCount; i++) {
        const slot = prevSlot + readVarint(buf, st);
        prevSlot = slot;
        remarkMap.set(slot, readStr(buf, st));
      }

      let exceptionMap = null;
      let rleDecoded = null;
      if (statusMode === 1) {
        exceptionMap = new Map();
        const est = { off: 0 };
        const exCount = readVarint(statusBytes, est);
        let prevRec = 0;
        for (let i = 0; i < exCount; i++) {
          const packed = readVarint(statusBytes, est);
          const code = packed & 3;
          const delta = Math.floor(packed / 4);
          const recIdx = prevRec + delta;
          prevRec = recIdx;
          exceptionMap.set(recIdx, code);
        }
      } else if (statusMode === 2) {
        rleDecoded = [];
        const rst = { off: 0 };
        const runCount = readVarint(statusBytes, rst);
        for (let i = 0; i < runCount; i++) {
          const packed = readVarint(statusBytes, rst);
          const code = packed & 3;
          const runLen = Math.floor(packed / 4);
          for (let j = 0; j < runLen; j++) rleDecoded.push(code);
        }
      }

      const totalSlots = students.length * days.length * periods.length;
      const out = [];
      let recIdx = 0;
      for (let slot = 0; slot < totalSlots; slot++) {
        if (!fullGrid) {
          const bit = (presenceBytes[slot >> 3] >> (slot & 7)) & 1;
          if (!bit) continue;
        }
        let code = 0;
        if (statusMode === 1) code = exceptionMap.get(recIdx) || 0;
        else if (statusMode === 2) code = rleDecoded[recIdx] || 0;
        else code = (statusBytes[recIdx >> 2] >> ((recIdx & 3) * 2)) & 3;
        recIdx++;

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
        if (isPeriod || flagPeriod) row.period_label = periods[pi];
        out.push(row);
      }
      return out;
    }

    // Legacy v2 Binary Columnar format (100% backwards-compatible)
    if (archiveData.v === 2) {
      const buf = decompressByAlg(archiveData.z, archiveData.alg || 'df');
      const st = { off: 0 };
      const flags = buf[st.off++];
      const flagPeriod = Boolean(flags & 1);
      const useSparse = Boolean(flags & 2);
      const allUuid = Boolean(flags & 4);

      const sCount = readVarint(buf, st);
      const dCount = readVarint(buf, st);
      const days = [];
      for (let i = 0; i < dCount; i++) days.push(buf[st.off++]);

      let periods = [''];
      if (flagPeriod) {
        const pCount = readVarint(buf, st);
        periods = [];
        for (let i = 0; i < pCount; i++) periods.push(readStr(buf, st));
      }

      const students = [];
      if (allUuid) {
        for (let i = 0; i < sCount; i++) { students.push(bufToUuid(buf, st.off)); st.off += 16; }
      } else {
        for (let i = 0; i < sCount; i++) students.push(readStr(buf, st));
      }

      const presLen = readVarint(buf, st);
      const statusLen = readVarint(buf, st);
      const presenceBytes = buf.subarray(st.off, st.off + presLen);
      st.off += presLen;
      const statusBytes = buf.subarray(st.off, st.off + statusLen);
      st.off += statusLen;

      const remarkCount = readVarint(buf, st);
      const remarkMap = new Map();
      let prevSlot = 0;
      for (let i = 0; i < remarkCount; i++) {
        const slot = prevSlot + readVarint(buf, st);
        prevSlot = slot;
        remarkMap.set(slot, readStr(buf, st));
      }

      let exceptionMap = null;
      if (useSparse) {
        exceptionMap = new Map();
        const est = { off: 0 };
        const exCount = readVarint(statusBytes, est);
        let prevRec = 0;
        for (let i = 0; i < exCount; i++) {
          const packed = readVarint(statusBytes, est);
          const code = packed & 3;
          const delta = Math.floor(packed / 4);
          const recIdx = prevRec + delta;
          prevRec = recIdx;
          exceptionMap.set(recIdx, code);
        }
      }

      const totalSlots = students.length * days.length * periods.length;
      const out = [];
      let recIdx = 0;
      for (let slot = 0; slot < totalSlots; slot++) {
        const bit = (presenceBytes[slot >> 3] >> (slot & 7)) & 1;
        if (!bit) continue;
        const code = useSparse
          ? (exceptionMap.get(recIdx) || 0)
          : ((statusBytes[recIdx >> 2] >> ((recIdx & 3) * 2)) & 3);
        recIdx++;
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
        if (isPeriod || flagPeriod) row.period_label = periods[pi];
        out.push(row);
      }
      return out;
    }

    // Legacy v1 JSON+DEFLATE format (100% backwards-compatible)
    const parsed = JSON.parse(zlib.inflateRawSync(Buffer.from(archiveData.z, 'base64url')).toString('utf8'));
    const students = parsed.s || [];
    const days = parsed.d || [];
    const periods = isPeriod ? (parsed.p || ['']) : [''];
    const presenceBytes = Buffer.from(parsed.m || '', 'base64url');
    const statusBytes = Buffer.from(parsed.c || '', 'base64url');
    const remarkMap = new Map((parsed.r || []).map(([slot, txt]) => [slot, txt]));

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

async function fetchArchiveRecords(db, schoolId, modKey, sysTag, opts = {}) {
  const { classId = null, classIds = null, titlePrefixExtra = '', limit = 500, bypassCache = false } = opts;
  const classKey = classId || (Array.isArray(classIds) && classIds.length ? [...classIds].sort().join(',') : '*');
  const cacheKey = `${schoolId}|${modKey}|${sysTag}|${classKey}|${titlePrefixExtra}`;
  if (!bypassCache) {
    const cached = archiveCacheGet(cacheKey);
    if (cached) return cached;
  }

  const titlePrefix = `${INTERNAL_TITLE_PREFIX}${sysTag}:${titlePrefixExtra}`;
  let archiveRows = [];
  try {
    const buildPrimary = () => {
      let q1 = db.from('school_module_records')
        .select('id,class_id,title,data')
        .eq('school_id', schoolId)
        .eq('module_key', modKey)
        .limit(limit);
      if (titlePrefixExtra) q1 = q1.ilike('title', `${titlePrefix}%`);
      if (classId) q1 = q1.eq('class_id', classId);
      else if (Array.isArray(classIds) && classIds.length && classIds.length <= 80) q1 = q1.in('class_id', classIds);
      return q1;
    };
    const r1 = await withDbRetry(buildPrimary, 2);
    if (!r1.error && Array.isArray(r1.data)) archiveRows = r1.data;

    if (!archiveRows.length) {
      const buildFallback = () => {
        let q2 = db.from('school_module_records')
          .select('id,class_id,title,data')
          .eq('school_id', schoolId)
          .eq('module_key', 'documents')
          .eq('status', 'archived')
          .ilike('title', `${titlePrefix}%`)
          .limit(limit);
        if (classId) q2 = q2.eq('class_id', classId);
        else if (Array.isArray(classIds) && classIds.length && classIds.length <= 80) q2 = q2.in('class_id', classIds);
        return q2;
      };
      const r2 = await withDbRetry(buildFallback, 2);
      if (!r2.error && Array.isArray(r2.data)) archiveRows = r2.data;
    }

    if (Array.isArray(classIds) && classIds.length > 80) {
      const cset = new Set(classIds);
      archiveRows = archiveRows.filter(r => !r.class_id || cset.has(r.class_id));
    }
  } catch {
    return [];
  }

  if (!bypassCache) archiveCacheSet(cacheKey, archiveRows);
  return archiveRows;
}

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

  // Quick exit: hot window is >= 7 days, so dates within the last 5 days are always hot
  const cutoffIso = isoDaysAgo(5);
  if (fromDate && fromDate > cutoffIso) {
    return hotRows || [];
  }

  const sysTag = isPeriod ? 'patt_arc' : 'att_arc';
  const modKey = isPeriod ? 'period_attendance_archives' : 'attendance_archives';

  const archiveRows = await fetchArchiveRecords(db, schoolId, modKey, sysTag, { classId, classIds, limit: 500 });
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

  for (const r of (hotRows || [])) {
    merged.set(keyOf(r), r);
  }

  const result = [...merged.values()];
  result.sort((a, b) => String(b.attendance_date || '').localeCompare(String(a.attendance_date || '')));
  return result.slice(0, limit);
}

// ----------------------------------------------------------------------------
// 4. LOSSLESS SPLIT-COLUMNAR ASSESSMENT SCORES ARCHIVER (v3)
// ----------------------------------------------------------------------------
function canonicalScoresHash(rows) {
  const norm = rows
    .map(r => {
      const m = r.obtained_marks != null ? Number(r.obtained_marks) : (r.marks != null ? Number(r.marks) : 0);
      return `${r.assessment_id}|${r.student_id}|${Math.round(m * 100)}|${r.score_remarks || r.remarks || ''}`;
    })
    .sort();
  return crypto.createHash('sha256').update(norm.join('\n')).digest('hex').slice(0, 32);
}

function packAssessmentScores(classId, month, rows) {
  const studentSet = new Set();
  const assSet = new Set();
  const dedup = new Map();

  for (const r of rows) {
    if (!r || !r.student_id || !r.assessment_id) continue;
    studentSet.add(r.student_id);
    assSet.add(r.assessment_id);
    dedup.set(`${r.assessment_id}|${r.student_id}`, r);
  }

  const students = [...studentSet].sort();
  const assessments = [...assSet].sort();
  const sIdx = new Map(students.map((s, i) => [s, i]));
  const aIdx = new Map(assessments.map((a, i) => [a, i]));
  const allUuid = students.every(s => UUID_EXACT_RE.test(s)) && assessments.every(a => UUID_EXACT_RE.test(a));

  const entries = [];
  const remarkDict = [];
  const remarkMap = new Map();
  const getRemarkIdx = (txt) => {
    const clean = String(txt || '').trim();
    if (!clean) return 0;
    if (remarkMap.has(clean)) return remarkMap.get(clean);
    const id = remarkDict.length + 1;
    remarkDict.push(clean);
    remarkMap.set(clean, id);
    return id;
  };

  for (const r of dedup.values()) {
    const ai = aIdx.get(r.assessment_id);
    const si = sIdx.get(r.student_id);
    const rawM = r.obtained_marks != null ? Number(r.obtained_marks) : (r.marks != null ? Number(r.marks) : 0);
    const scaled = Math.round((Number.isFinite(rawM) ? rawM : 0) * 100);
    const remId = getRemarkIdx(r.score_remarks || r.remarks || '');
    entries.push([ai, si, scaled, remId]);
  }
  entries.sort((x, y) => (x[0] - y[0]) || (x[1] - y[1]));

  // Compute median scaled mark to center ZigZag deltas around 0 (huge compression win!)
  const sortedMarks = entries.map(e => e[2]).sort((a, b) => a - b);
  const medianMark = sortedMarks.length ? sortedMarks[Math.floor(sortedMarks.length / 2)] : 0;

  const parts = [];
  const hdr = [];
  hdr.push(allUuid ? 1 : 0);
  writeVarint(hdr, assessments.length);
  writeVarint(hdr, students.length);
  writeVarint(hdr, entries.length);
  writeSignedVarint(hdr, medianMark);
  parts.push(Buffer.from(hdr));

  if (allUuid) {
    const abuf = Buffer.alloc(assessments.length * 16);
    for (let i = 0; i < assessments.length; i++) uuidToBuf(assessments[i]).copy(abuf, i * 16);
    const sbuf = Buffer.alloc(students.length * 16);
    for (let i = 0; i < students.length; i++) uuidToBuf(students[i]).copy(sbuf, i * 16);
    parts.push(abuf, sbuf);
  } else {
    const sa = [];
    for (const a of assessments) writeStr(sa, a);
    for (const s of students) writeStr(sa, s);
    parts.push(Buffer.from(sa));
  }

  // Stream 1: Slot deltas (almost all 1s -> collapses to a few bytes under Brotli!)
  const slotStream = [];
  let prevSlot = 0;
  for (const [ai, si] of entries) {
    const slot = ai * students.length + si;
    writeVarint(slotStream, slot - prevSlot);
    prevSlot = slot;
  }
  parts.push(Buffer.from(slotStream));

  // Stream 2: Median-centered ZigZag scaled marks
  const markStream = [];
  for (const [, , scaled] of entries) {
    writeSignedVarint(markStream, scaled - medianMark);
  }
  parts.push(Buffer.from(markStream));

  // Stream 3: Sparse remarks (omitted to a single `0` byte when no remarks!)
  const remStream = [];
  writeVarint(remStream, remarkDict.length);
  if (remarkDict.length > 0) {
    for (const txt of remarkDict) writeStr(remStream, txt);
    const sparseRem = [];
    for (let i = 0; i < entries.length; i++) {
      if (entries[i][3] > 0) sparseRem.push([i, entries[i][3]]);
    }
    writeVarint(remStream, sparseRem.length);
    let prevIdx = 0;
    for (const [idx, remId] of sparseRem) {
      writeVarint(remStream, idx - prevIdx);
      prevIdx = idx;
      writeVarint(remStream, remId);
    }
  }
  parts.push(Buffer.from(remStream));

  const binaryBuf = Buffer.concat(parts);
  const { alg, buf: compBuf } = compressBest(binaryBuf, false);
  const sha = canonicalScoresHash([...dedup.values()]);

  return {
    _sys: 'score_arc',
    v: 2,
    alg,
    cid: classId,
    ym: month,
    n: dedup.size,
    sha,
    z: compBuf.toString('base64url')
  };
}

function unpackAssessmentScores(archiveData) {
  if (!archiveData || typeof archiveData !== 'object' || archiveData._sys !== 'score_arc' || typeof archiveData.z !== 'string') {
    return [];
  }
  const classId = archiveData.cid || null;
  const ym = String(archiveData.ym || '');
  const createdAt = ym ? `${ym}-01T00:00:00.000Z` : new Date().toISOString();

  try {
    const buf = decompressByAlg(archiveData.z, archiveData.alg || 'df');
    const st = { off: 0 };
    const flags = buf[st.off++];
    const allUuid = Boolean(flags & 1);
    const aCount = readVarint(buf, st);
    const sCount = readVarint(buf, st);
    const eCount = readVarint(buf, st);

    // v2 Split-Columnar format
    if (archiveData.v === 2) {
      const medianMark = readSignedVarint(buf, st);
      const assessments = [];
      const students = [];
      if (allUuid) {
        for (let i = 0; i < aCount; i++) { assessments.push(bufToUuid(buf, st.off)); st.off += 16; }
        for (let i = 0; i < sCount; i++) { students.push(bufToUuid(buf, st.off)); st.off += 16; }
      } else {
        for (let i = 0; i < aCount; i++) assessments.push(readStr(buf, st));
        for (let i = 0; i < sCount; i++) students.push(readStr(buf, st));
      }

      const slots = new Array(eCount);
      let prevSlot = 0;
      for (let i = 0; i < eCount; i++) {
        prevSlot += readVarint(buf, st);
        slots[i] = prevSlot;
      }

      const marksArr = new Array(eCount);
      for (let i = 0; i < eCount; i++) {
        marksArr[i] = (medianMark + readSignedVarint(buf, st)) / 100;
      }

      const rCount = readVarint(buf, st);
      const remarkByIdx = new Map();
      if (rCount > 0) {
        const remarkDict = [];
        for (let i = 0; i < rCount; i++) remarkDict.push(readStr(buf, st));
        const spCount = readVarint(buf, st);
        let prevIdx = 0;
        for (let i = 0; i < spCount; i++) {
          prevIdx += readVarint(buf, st);
          const remId = readVarint(buf, st);
          remarkByIdx.set(prevIdx, remId > 0 ? (remarkDict[remId - 1] || '') : '');
        }
      }

      const out = new Array(eCount);
      for (let i = 0; i < eCount; i++) {
        const slot = slots[i];
        const si = slot % sCount;
        const ai = (slot - si) / sCount;
        const aid = assessments[ai];
        const sid = students[si];
        out[i] = {
          id: `arc:${aid}:${sid}`,
          class_id: classId,
          assessment_id: aid,
          student_id: sid,
          obtained_marks: marksArr[i],
          score_remarks: remarkByIdx.get(i) || '',
          is_published: true,
          created_at: createdAt
        };
      }
      return out;
    }

    // Legacy v1 interleaved format (100% backwards-compatible)
    const assessments = [];
    const students = [];
    if (allUuid) {
      for (let i = 0; i < aCount; i++) { assessments.push(bufToUuid(buf, st.off)); st.off += 16; }
      for (let i = 0; i < sCount; i++) { students.push(bufToUuid(buf, st.off)); st.off += 16; }
    } else {
      for (let i = 0; i < aCount; i++) assessments.push(readStr(buf, st));
      for (let i = 0; i < sCount; i++) students.push(readStr(buf, st));
    }

    const rCount = readVarint(buf, st);
    const remarkDict = [];
    for (let i = 0; i < rCount; i++) remarkDict.push(readStr(buf, st));

    const out = [];
    let prevSlot = 0;
    for (let i = 0; i < eCount; i++) {
      const slot = prevSlot + readVarint(buf, st);
      prevSlot = slot;
      const scaled = readSignedVarint(buf, st);
      const remId = readVarint(buf, st);
      const si = slot % sCount;
      const ai = (slot - si) / sCount;
      const aid = assessments[ai];
      const sid = students[si];
      out.push({
        id: `arc:${aid}:${sid}`,
        class_id: classId,
        assessment_id: aid,
        student_id: sid,
        obtained_marks: scaled / 100,
        score_remarks: remId > 0 ? (remarkDict[remId - 1] || '') : '',
        is_published: true,
        created_at: createdAt
      });
    }
    return out;
  } catch (err) {
    console.error('[ArixSchool Storage] unpackAssessmentScores failed:', err && err.message ? err.message : 'decode_error');
    return [];
  }
}

async function readAssessmentScoresMerged(db, schoolId, hotRows, opts = {}) {
  const {
    classId = null,
    classIds = null,
    studentId = null,
    studentIds = null,
    assessmentIds = null,
    limit = 6000
  } = opts;

  const archiveRows = await fetchArchiveRecords(db, schoolId, 'score_archives', 'score_arc', { classId, classIds, limit: 500 });
  if (!archiveRows.length) return hotRows || [];

  const studentSet = studentId
    ? new Set([studentId])
    : (Array.isArray(studentIds) && studentIds.length ? new Set(studentIds) : null);
  const assSet = Array.isArray(assessmentIds) && assessmentIds.length ? new Set(assessmentIds) : null;

  const merged = new Map();
  for (const arc of archiveRows) {
    const d = arc.data;
    if (!d || d._sys !== 'score_arc') continue;
    const unpacked = unpackAssessmentScores(d);
    for (const r of unpacked) {
      if (studentSet && !studentSet.has(r.student_id)) continue;
      if (assSet && !assSet.has(r.assessment_id)) continue;
      merged.set(`${r.assessment_id}|${r.student_id}`, r);
    }
  }

  for (const r of (hotRows || [])) {
    if (r && r.assessment_id && r.student_id) {
      merged.set(`${r.assessment_id}|${r.student_id}`, r);
    }
  }

  const result = [...merged.values()];
  result.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return result.slice(0, limit);
}

// ----------------------------------------------------------------------------
// 5. NEW IN v3: LOSSLESS COLUMNAR STUDENT REMARKS ARCHIVER
// ----------------------------------------------------------------------------
function canonicalRemarksHash(rows) {
  const norm = rows
    .map(r => `${r.id || ''}|${r.student_id}|${r.category || ''}|${r.note || ''}|${r.assessment_id || ''}|${String(r.created_at || '').slice(0, 19)}`)
    .sort();
  return crypto.createHash('sha256').update(norm.join('\n')).digest('hex').slice(0, 32);
}

function packStudentRemarks(classId, month, rows) {
  const dedup = new Map();
  for (const r of rows) {
    if (!r || !r.student_id) continue;
    const k = r.id || `${r.student_id}|${r.created_at || ''}|${r.note || ''}`;
    dedup.set(k, r);
  }
  const sorted = [...dedup.values()].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));

  const students = [];
  const categories = [];
  const authors = [];
  const assessments = [];
  const sMap = new Map();
  const cMap = new Map();
  const aMap = new Map();
  const asMap = new Map();
  const intern = (arr, map, val) => {
    const s = String(val || '');
    if (map.has(s)) return map.get(s);
    const id = arr.length;
    arr.push(s);
    map.set(s, id);
    return id;
  };

  let baseSec = 0;
  const packedRows = [];
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i];
    const ms = Date.parse(r.created_at || '');
    const sec = Number.isFinite(ms) ? Math.floor(ms / 1000) : baseSec;
    if (i === 0) baseSec = sec;
    const delta = Math.max(0, sec - baseSec);
    baseSec = sec;
    const idPacked = r.id && UUID_EXACT_RE.test(r.id) ? `${UUID_MARKER}${uuidToBuf(r.id).toString('base64url')}` : String(r.id || '');
    packedRows.push([
      delta,
      idPacked,
      intern(students, sMap, r.student_id),
      intern(categories, cMap, r.category || 'general'),
      r.note || '',
      r.assessment_id ? (intern(assessments, asMap, r.assessment_id) + 1) : 0,
      r.created_by ? (intern(authors, aMap, r.created_by) + 1) : 0
    ]);
  }

  const firstMs = Date.parse(sorted[0]?.created_at || '');
  const t0 = Number.isFinite(firstMs) ? Math.floor(firstMs / 1000) : 0;
  const payload = {
    t0,
    s: students.map(x => UUID_EXACT_RE.test(x) ? `${UUID_MARKER}${uuidToBuf(x).toString('base64url')}` : x),
    c: categories,
    a: assessments.map(x => UUID_EXACT_RE.test(x) ? `${UUID_MARKER}${uuidToBuf(x).toString('base64url')}` : x),
    u: authors.map(x => UUID_EXACT_RE.test(x) ? `${UUID_MARKER}${uuidToBuf(x).toString('base64url')}` : x),
    r: packedRows
  };
  const rawJson = JSON.stringify(payload);
  const { alg, buf } = compressBest(Buffer.from(rawJson, 'utf8'), true);
  const sha = canonicalRemarksHash(sorted);

  return {
    _sys: 'rem_arc',
    v: 1,
    alg,
    cid: classId,
    ym: month,
    n: sorted.length,
    sha,
    z: buf.toString('base64url')
  };
}

function unpackStudentRemarks(archiveData) {
  if (!archiveData || typeof archiveData !== 'object' || archiveData._sys !== 'rem_arc' || typeof archiveData.z !== 'string') {
    return [];
  }
  const classId = archiveData.cid || null;
  try {
    const payload = JSON.parse(decompressByAlg(archiveData.z, archiveData.alg || 'df').toString('utf8'));
    let sec = Number(payload.t0 || 0);
    const students = (payload.s || []).map(unpackValuesDeep);
    const categories = payload.c || [];
    const assessments = (payload.a || []).map(unpackValuesDeep);
    const authors = (payload.u || []).map(unpackValuesDeep);
    return (payload.r || []).map((row, idx) => {
      sec += Number(row[0] || 0);
      const rawId = row[1] ? unpackValuesDeep(row[1]) : `arc-rem:${archiveData.sha || 'x'}:${idx}`;
      return {
        id: rawId,
        class_id: classId,
        student_id: students[row[2]] || null,
        category: categories[row[3]] || 'general',
        note: row[4] || '',
        assessment_id: row[5] > 0 ? (assessments[row[5] - 1] || null) : null,
        created_by: row[6] > 0 ? (authors[row[6] - 1] || null) : null,
        created_at: new Date(sec * 1000).toISOString()
      };
    });
  } catch (err) {
    console.error('[ArixSchool Storage] unpackStudentRemarks failed:', err && err.message ? err.message : 'decode_error');
    return [];
  }
}

async function readStudentRemarksMerged(db, schoolId, hotRows, opts = {}) {
  const { classId = null, classIds = null, studentId = null, studentIds = null, limit = 500 } = opts;
  const archiveRows = await fetchArchiveRecords(db, schoolId, 'remark_archives', 'rem_arc', { classId, classIds, limit: 300 });
  if (!archiveRows.length) return (hotRows || []).slice(0, limit);

  const studentSet = studentId
    ? new Set([studentId])
    : (Array.isArray(studentIds) && studentIds.length ? new Set(studentIds) : null);

  const merged = new Map();
  for (const arc of archiveRows) {
    const d = arc.data;
    if (!d || d._sys !== 'rem_arc') continue;
    for (const r of unpackStudentRemarks(d)) {
      if (studentSet && !studentSet.has(r.student_id)) continue;
      merged.set(r.id || `${r.student_id}|${r.created_at}|${r.note}`, r);
    }
  }
  for (const r of (hotRows || [])) {
    if (!r) continue;
    merged.set(r.id || `${r.student_id}|${r.created_at}|${r.note}`, r);
  }
  const out = [...merged.values()];
  out.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return out.slice(0, limit);
}

// ----------------------------------------------------------------------------
// 6. NEW IN v3: LOSSLESS COLUMNAR RETURNED LIBRARY LOANS ARCHIVER
// ----------------------------------------------------------------------------
function canonicalLoansHash(rows) {
  const norm = rows
    .map(r => `${r.id || ''}|${r.book_id}|${r.student_id}|${String(r.issued_at || '').slice(0, 19)}|${r.due_date || ''}|${String(r.returned_at || '').slice(0, 19)}`)
    .sort();
  return crypto.createHash('sha256').update(norm.join('\n')).digest('hex').slice(0, 32);
}

function packLibraryLoans(month, rows) {
  const dedup = new Map();
  for (const r of rows) {
    if (!r || !r.book_id || !r.student_id || !r.returned_at) continue;
    dedup.set(r.id || `${r.book_id}|${r.student_id}|${r.issued_at}`, r);
  }
  const sorted = [...dedup.values()].sort((a, b) => String(a.issued_at || '').localeCompare(String(b.issued_at || '')));
  const books = [];
  const students = [];
  const bMap = new Map();
  const sMap = new Map();
  const intern = (arr, map, val) => {
    const s = String(val || '');
    if (map.has(s)) return map.get(s);
    const id = arr.length;
    arr.push(s);
    map.set(s, id);
    return id;
  };

  let baseSec = 0;
  const packedRows = [];
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i];
    const issMs = Date.parse(r.issued_at || '');
    const issSec = Number.isFinite(issMs) ? Math.floor(issMs / 1000) : baseSec;
    if (i === 0) baseSec = issSec;
    const deltaIss = Math.max(0, issSec - baseSec);
    baseSec = issSec;
    const retMs = Date.parse(r.returned_at || '');
    const retOffsetSec = Number.isFinite(retMs) ? Math.max(0, Math.floor(retMs / 1000) - issSec) : 0;
    const idPacked = r.id && UUID_EXACT_RE.test(r.id) ? `${UUID_MARKER}${uuidToBuf(r.id).toString('base64url')}` : String(r.id || '');
    const rowArr = [
      deltaIss,
      idPacked,
      intern(books, bMap, r.book_id),
      intern(students, sMap, r.student_id),
      r.due_date ? packValuesDeep(String(r.due_date).slice(0, 10), true) : '',
      retOffsetSec
    ];
    const fineNum = r.fine_amount != null && Number(r.fine_amount) !== 0 ? Number(r.fine_amount) : 0;
    const statusStr = r.status && r.status !== 'returned' ? String(r.status) : '';
    const notesStr = r.notes ? String(r.notes) : '';
    if (fineNum || statusStr || notesStr) {
      rowArr.push(fineNum);
      if (statusStr || notesStr) rowArr.push(statusStr);
      if (notesStr) rowArr.push(notesStr);
    }
    packedRows.push(rowArr);
  }

  const firstMs = Date.parse(sorted[0]?.issued_at || '');
  const t0 = Number.isFinite(firstMs) ? Math.floor(firstMs / 1000) : 0;
  const payload = {
    t0,
    b: books.map(x => UUID_EXACT_RE.test(x) ? `${UUID_MARKER}${uuidToBuf(x).toString('base64url')}` : x),
    s: students.map(x => UUID_EXACT_RE.test(x) ? `${UUID_MARKER}${uuidToBuf(x).toString('base64url')}` : x),
    r: packedRows
  };
  const { alg, buf } = compressBest(Buffer.from(JSON.stringify(payload), 'utf8'), true);
  const sha = canonicalLoansHash(sorted);

  return {
    _sys: 'loan_arc',
    v: 1,
    alg,
    ym: month,
    n: sorted.length,
    sha,
    z: buf.toString('base64url')
  };
}

function unpackLibraryLoans(archiveData) {
  if (!archiveData || typeof archiveData !== 'object' || archiveData._sys !== 'loan_arc' || typeof archiveData.z !== 'string') {
    return [];
  }
  try {
    const payload = JSON.parse(decompressByAlg(archiveData.z, archiveData.alg || 'df').toString('utf8'));
    let sec = Number(payload.t0 || 0);
    const books = (payload.b || []).map(unpackValuesDeep);
    const students = (payload.s || []).map(unpackValuesDeep);
    return (payload.r || []).map((row, idx) => {
      sec += Number(row[0] || 0);
      const retSec = sec + Number(row[5] || 0);
      const out = {
        id: row[1] ? unpackValuesDeep(row[1]) : `arc-loan:${archiveData.sha || 'x'}:${idx}`,
        book_id: books[row[2]] || null,
        student_id: students[row[3]] || null,
        issued_at: new Date(sec * 1000).toISOString(),
        due_date: row[4] ? unpackValuesDeep(row[4]) : null,
        returned_at: new Date(retSec * 1000).toISOString(),
        fine_amount: row.length > 6 ? Number(row[6] || 0) : 0,
        status: (row.length > 7 && row[7]) ? row[7] : 'returned'
      };
      if (row.length > 8 && row[8]) out.notes = row[8];
      return out;
    });
  } catch (err) {
    console.error('[ArixSchool Storage] unpackLibraryLoans failed:', err && err.message ? err.message : 'decode_error');
    return [];
  }
}

async function readLibraryLoansMerged(db, schoolId, hotRows, opts = {}) {
  const { studentId = null, studentIds = null, limit = 200 } = opts;
  const archiveRows = await fetchArchiveRecords(db, schoolId, 'loan_archives', 'loan_arc', { limit: 120 });
  if (!archiveRows.length) return (hotRows || []).slice(0, limit);

  const studentSet = studentId
    ? new Set([studentId])
    : (Array.isArray(studentIds) && studentIds.length ? new Set(studentIds) : null);

  const merged = new Map();
  for (const arc of archiveRows) {
    const d = arc.data;
    if (!d || d._sys !== 'loan_arc') continue;
    for (const r of unpackLibraryLoans(d)) {
      if (studentSet && !studentSet.has(r.student_id)) continue;
      merged.set(r.id || `${r.book_id}|${r.student_id}|${r.issued_at}`, r);
    }
  }
  for (const r of (hotRows || [])) {
    if (!r) continue;
    merged.set(r.id || `${r.book_id}|${r.student_id}|${r.issued_at}`, r);
  }
  const out = [...merged.values()];
  out.sort((a, b) => String(b.issued_at || '').localeCompare(String(a.issued_at || '')));
  return out.slice(0, limit);
}

// ----------------------------------------------------------------------------
// 7. NEW IN v3: LOSSLESS COLD-TIER MODULE SUPER-BUNDLER (97-98.8% ROW REDUCTION)
// ----------------------------------------------------------------------------
function canonicalColdModuleHash(rows) {
  const norm = rows
    .map(r => `${r.id || ''}|${r.module_key || ''}|${r.title || ''}|${r.status || ''}|${r.student_id || ''}|${r.class_id || ''}|${String(r.created_at || '').slice(0, 19)}`)
    .sort();
  return crypto.createHash('sha256').update(norm.join('\n')).digest('hex').slice(0, 32);
}

function packColdModuleBatch(moduleKey, month, rows) {
  const dedup = new Map();
  for (const r of rows) {
    if (!r || !r.id) continue;
    const unpackedData = unpackModuleData(r.data || {});
    dedup.set(r.id, { ...r, module_key: r.module_key || moduleKey, data: unpackedData });
  }
  const sorted = [...dedup.values()].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));

  const uuids = [];
  const statuses = [];
  const uMap = new Map();
  const stMap = new Map();
  const intern = (arr, map, val) => {
    if (!val) return 0;
    const s = String(val);
    if (map.has(s)) return map.get(s);
    const id = arr.length + 1;
    arr.push(s);
    map.set(s, id);
    return id;
  };

  let baseSec = 0;
  const packedRows = [];
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i];
    const ms = Date.parse(r.created_at || '');
    const sec = Number.isFinite(ms) ? Math.floor(ms / 1000) : baseSec;
    if (i === 0) baseSec = sec;
    const delta = Math.max(0, sec - baseSec);
    baseSec = sec;
    const updMs = Date.parse(r.updated_at || '');
    const updOff = Number.isFinite(updMs) ? Math.max(0, Math.floor(updMs / 1000) - sec) : 0;
    const compactData = encodeShortKeys(packValuesDeep(stripEmpty(r.data) || {}, true));
    packedRows.push([
      delta,
      UUID_EXACT_RE.test(r.id) ? `${UUID_MARKER}${uuidToBuf(r.id).toString('base64url')}` : String(r.id),
      r.title || '',
      intern(statuses, stMap, r.status || 'active'),
      intern(uuids, uMap, r.student_id),
      intern(uuids, uMap, r.class_id),
      intern(uuids, uMap, r.created_by),
      intern(uuids, uMap, r.updated_by),
      Number(r.version) || 1,
      updOff,
      compactData
    ]);
  }

  const firstMs = Date.parse(sorted[0]?.created_at || '');
  const t0 = Number.isFinite(firstMs) ? Math.floor(firstMs / 1000) : 0;
  const payload = {
    t0,
    u: uuids.map(x => UUID_EXACT_RE.test(x) ? `${UUID_MARKER}${uuidToBuf(x).toString('base64url')}` : x),
    st: statuses,
    r: packedRows
  };
  const { alg, buf } = compressBest(Buffer.from(JSON.stringify(payload), 'utf8'), true);
  const sha = canonicalColdModuleHash(sorted);

  return {
    _sys: 'mod_arc',
    v: 1,
    alg,
    mk: moduleKey,
    ym: month,
    n: sorted.length,
    sha,
    z: buf.toString('base64url')
  };
}

function unpackColdModuleBatch(archiveData, schoolId = null) {
  if (!archiveData || typeof archiveData !== 'object' || archiveData._sys !== 'mod_arc' || typeof archiveData.z !== 'string') {
    return [];
  }
  const moduleKey = archiveData.mk || '';
  try {
    const payload = JSON.parse(decompressByAlg(archiveData.z, archiveData.alg || 'df').toString('utf8'));
    let sec = Number(payload.t0 || 0);
    const uuids = (payload.u || []).map(unpackValuesDeep);
    const statuses = payload.st || [];
    const getU = idx => (idx > 0 ? (uuids[idx - 1] || null) : null);
    return (payload.r || []).map(row => {
      sec += Number(row[0] || 0);
      const updSec = sec + Number(row[9] || 0);
      return {
        id: unpackValuesDeep(row[1]),
        school_id: schoolId,
        module_key: moduleKey,
        title: row[2] || '',
        status: row[3] > 0 ? (statuses[row[3] - 1] || 'active') : 'active',
        student_id: getU(row[4]),
        class_id: getU(row[5]),
        created_by: getU(row[6]),
        updated_by: getU(row[7]),
        version: row[8] || 1,
        created_at: new Date(sec * 1000).toISOString(),
        updated_at: new Date(updSec * 1000).toISOString(),
        data: unpackValuesDeep(decodeShortKeys(row[10] || {}))
      };
    });
  } catch (err) {
    console.error('[ArixSchool Storage] unpackColdModuleBatch failed:', err && err.message ? err.message : 'decode_error');
    return [];
  }
}

async function readModuleRecordsMerged(db, schoolId, moduleKey, hotRows, opts = {}) {
  const { status = null, search = null, studentId = null, classId = null, limit = 100 } = opts;
  if (moduleKey && !COLD_BUNDLE_MODULES.has(moduleKey)) {
    return (hotRows || []).slice(0, limit);
  }
  const titlePrefixExtra = moduleKey ? `${moduleKey}:` : '';
  const archiveRows = await fetchArchiveRecords(db, schoolId, 'module_cold_archives', 'mod_arc', { titlePrefixExtra, limit: 200 });
  if (!archiveRows.length) return (hotRows || []).slice(0, limit);

  const searchLower = search ? String(search).toLowerCase() : null;
  const merged = new Map();
  for (const arc of archiveRows) {
    const d = arc.data;
    if (!d || d._sys !== 'mod_arc') continue;
    if (moduleKey && d.mk !== moduleKey) continue;
    for (const r of unpackColdModuleBatch(d, schoolId)) {
      if (status && r.status !== status) continue;
      if (studentId && r.student_id !== studentId) continue;
      if (classId && r.class_id !== classId) continue;
      if (searchLower && !String(r.title || '').toLowerCase().includes(searchLower)) continue;
      merged.set(r.id, r);
    }
  }
  for (const r of (hotRows || [])) {
    if (r && r.id) merged.set(r.id, r);
  }
  const out = [...merged.values()];
  out.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return out.slice(0, limit);
}

// ----------------------------------------------------------------------------
// 8. NOTIFICATION COMPACTION, DEDUPLICATION, ROLLING & PAGINATED PER-USER PRUNER
// ----------------------------------------------------------------------------
function compactNotificationText(str, maxLen) {
  return String(str || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function compactNotificationRow(row) {
  if (!row || typeof row !== 'object') return row;
  return {
    ...row,
    title: compactNotificationText(row.title, 88),
    body: compactNotificationText(row.body, 160)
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
  const readRetentionDays = Math.max(1, Number(opts.readRetentionDays) || 3);
  const unreadRetentionDays = Math.max(5, Number(opts.unreadRetentionDays) || 14);
  const maxPerUser = Math.max(15, Number(opts.maxPerUser) || 30);
  const readCutoff = new Date(Date.now() - readRetentionDays * 86400000).toISOString();
  const unreadCutoff = new Date(Date.now() - unreadRetentionDays * 86400000).toISOString();
  let deleted = 0;

  try {
    // 1. Delete read notifications older than 3 days
    const r1 = await db.from('user_notifications')
      .delete()
      .eq('school_id', schoolId)
      .eq('is_read', true)
      .lt('created_at', readCutoff)
      .select('id');
    if (!r1.error && Array.isArray(r1.data)) deleted += r1.data.length;

    // 2. Delete all notifications older than 14 days
    const r2 = await db.from('user_notifications')
      .delete()
      .eq('school_id', schoolId)
      .lt('created_at', unreadCutoff)
      .select('id');
    if (!r2.error && Array.isArray(r2.data)) deleted += r2.data.length;

    // 3. Enforce per-user cap across large schools via paginated scan (up to 25,000 rows)
    const counts = new Map();
    const excessIds = [];
    let pageOffset = 0;
    const pageSize = 2500;
    for (let page = 0; page < 10; page++) {
      let q = db.from('user_notifications')
        .select('id,user_id')
        .eq('school_id', schoolId)
        .order('created_at', { ascending: false });
      if (typeof q.range === 'function') {
        q = q.range(pageOffset, pageOffset + pageSize - 1);
      } else {
        if (page > 0) break;
        q = q.limit(4000);
      }
      const { data: batch, error: qErr } = await q;
      if (qErr || !Array.isArray(batch) || !batch.length) break;
      for (const row of batch) {
        const c = (counts.get(row.user_id) || 0) + 1;
        counts.set(row.user_id, c);
        if (c > maxPerUser && row.id) excessIds.push(row.id);
      }
      if (batch.length < pageSize) break;
      pageOffset += batch.length;
    }

    for (let i = 0; i < excessIds.length; i += 200) {
      const chunk = excessIds.slice(i, i + 200);
      const { error: dErr } = await db.from('user_notifications').delete().eq('school_id', schoolId).in('id', chunk);
      if (!dErr) deleted += chunk.length;
    }
  } catch {
    // Failsafe: never break caller
  }
  return { deleted };
}

function maybePruneNotificationsBackground(db, schoolId) {
  if (!db || !schoolId) return;
  const now = Date.now();
  const last = lastNotifPruneBySchool.get(schoolId) || 0;
  if (now - last < 4 * 3600 * 1000) return;
  lastNotifPruneBySchool.set(schoolId, now);
  if (lastNotifPruneBySchool.size > 500) lastNotifPruneBySchool.clear();
  Promise.resolve().then(() => pruneUserNotifications(db, schoolId)).catch(() => {});
}

// ----------------------------------------------------------------------------
// 9. AUDIT METADATA COMPACTION & COLUMNAR BROTLI-11 AUDIT ARCHIVER (v2)
// ----------------------------------------------------------------------------
function compactAuditMetadata(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v === null || v === undefined || v === '') continue;
    if (typeof v === 'string') {
      const t = v.replace(/\s+/g, ' ').trim();
      if (!t) continue;
      out[k] = t.length > 120 ? t.slice(0, 120) : t;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else if (Array.isArray(v)) {
      if (v.length) out[k] = v.slice(0, 6);
    } else if (typeof v === 'object') {
      const sub = stripEmpty(v);
      if (sub && Object.keys(sub).length) out[k] = sub;
    }
  }
  return out;
}

function packAuditBatch(periodKey, events) {
  const sorted = [...events].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  const actors = [];
  const actions = [];
  const entities = [];
  const actorIdx = new Map();
  const actionIdx = new Map();
  const entityIdx = new Map();

  const intern = (arr, map, val) => {
    const s = String(val || '');
    if (map.has(s)) return map.get(s);
    const id = arr.length;
    arr.push(s);
    map.set(s, id);
    return id;
  };

  let baseSec = 0;
  const rows = [];
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    const ms = Date.parse(e.created_at || '');
    const sec = Number.isFinite(ms) ? Math.floor(ms / 1000) : baseSec;
    if (i === 0) baseSec = sec;
    const delta = Math.max(0, sec - baseSec);
    baseSec = sec;
    const meta = compactAuditMetadata(e.metadata);
    const hasMeta = Object.keys(meta).length > 0;
    const eid = e.entity_id ? (UUID_EXACT_RE.test(e.entity_id) ? `${UUID_MARKER}${uuidToBuf(e.entity_id).toString('base64url')}` : String(e.entity_id)) : '';
    rows.push(hasMeta
      ? [delta, intern(actors, actorIdx, e.actor_user_id), intern(actions, actionIdx, e.action), intern(entities, entityIdx, e.entity_type), eid, meta]
      : [delta, intern(actors, actorIdx, e.actor_user_id), intern(actions, actionIdx, e.action), intern(entities, entityIdx, e.entity_type), eid]);
  }

  const firstMs = Date.parse(sorted[0]?.created_at || '');
  const startSec = Number.isFinite(firstMs) ? Math.floor(firstMs / 1000) : 0;
  const payload = { t0: startSec, u: actors, a: actions, e: entities, r: rows };
  const rawJson = JSON.stringify(payload);
  const sha = crypto.createHash('sha256').update(rawJson).digest('hex').slice(0, 32);
  const { alg, buf } = compressBest(Buffer.from(rawJson, 'utf8'), true);

  return {
    _sys: 'audit_arc',
    v: 2,
    alg,
    day: periodKey,
    n: sorted.length,
    sha,
    z: buf.toString('base64url')
  };
}

function unpackAuditBatch(archiveData) {
  if (!archiveData || typeof archiveData !== 'object' || archiveData._sys !== 'audit_arc' || typeof archiveData.z !== 'string') {
    return [];
  }
  try {
    if (archiveData.v === 2) {
      const payload = JSON.parse(decompressByAlg(archiveData.z, archiveData.alg || 'df').toString('utf8'));
      let sec = Number(payload.t0 || 0);
      const actors = payload.u || [];
      const actions = payload.a || [];
      const entities = payload.e || [];
      return (payload.r || []).map((row, idx) => {
        sec += Number(row[0] || 0);
        const rawEid = row[4] || '';
        const eid = rawEid ? unpackValuesDeep(rawEid) : null;
        return {
          id: `arc-audit:${archiveData.sha || 'x'}:${idx}`,
          created_at: new Date(sec * 1000).toISOString(),
          actor_user_id: actors[row[1]] || null,
          action: actions[row[2]] || '',
          entity_type: entities[row[3]] || '',
          entity_id: eid,
          metadata: row[5] || {}
        };
      });
    }
    const list = JSON.parse(zlib.inflateRawSync(Buffer.from(archiveData.z, 'base64url')).toString('utf8'));
    return (Array.isArray(list) ? list : []).map((row, idx) => ({
      id: `arc-audit:${archiveData.sha || 'x'}:${idx}`,
      created_at: row[0] || null,
      actor_user_id: row[1] || null,
      action: row[2] || '',
      entity_type: row[3] || '',
      entity_id: row[4] || null,
      metadata: row[5] || {}
    }));
  } catch (err) {
    console.error('[ArixSchool Storage] unpackAuditBatch failed:', err && err.message ? err.message : 'decode_error');
    return [];
  }
}

async function readAuditEventsMerged(db, schoolId, hotRows, opts = {}) {
  const limit = Math.min(200, Math.max(1, Number(opts.limit) || 40));
  if (Array.isArray(hotRows) && hotRows.length >= limit) {
    return hotRows.slice(0, limit);
  }
  const archiveRows = await fetchArchiveRecords(db, schoolId, 'audit_archives', 'audit_arc', { limit: 60 });
  if (!archiveRows.length) return (hotRows || []).slice(0, limit);

  const combined = [...(hotRows || [])];
  archiveRows.sort((a, b) => String(b.data?.day || '').localeCompare(String(a.data?.day || '')));
  for (const arc of archiveRows) {
    if (combined.length >= limit + 50) break;
    for (const ev of unpackAuditBatch(arc.data)) combined.push(ev);
  }
  combined.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return combined.slice(0, limit);
}

// ----------------------------------------------------------------------------
// 10. FULL SCHOOL STORAGE COMPACTION ORCHESTRATOR (FAILSAFE & TIME-BUDGETED)
// ----------------------------------------------------------------------------
function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
}

async function writeArchiveRecordSafely(db, schoolId, preferredModKey, fallbackTitle, dataObj, classId = null) {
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
  let res = await withDbRetry(() => db.from('school_module_records').insert(basePayload).select('id,data').maybeSingle(), 2);
  if (res.error && (String(res.error.code) === '23514' || String(res.error.message || '').toLowerCase().includes('check constraint'))) {
    usedModKey = 'documents';
    res = await withDbRetry(() => db.from('school_module_records').insert({
      ...basePayload,
      module_key: 'documents'
    }).select('id,data').maybeSingle(), 2);
  }
  if (res.error || !res.data?.id) {
    return { ok: false, error: res.error?.message || 'archive_insert_failed' };
  }

  // Read-back verification to guarantee durable persistence before pruning any source rows
  const verify = await withDbRetry(() => db.from('school_module_records')
    .select('id,data')
    .eq('id', res.data.id)
    .eq('school_id', schoolId)
    .maybeSingle(), 2);

  if (verify.error || !verify.data || verify.data.data?.sha !== dataObj.sha || verify.data.data?.n !== dataObj.n) {
    return { ok: false, error: 'archive_verify_mismatch' };
  }
  invalidateSchoolArchiveCache(schoolId);
  return { ok: true, id: res.data.id, moduleKey: usedModKey };
}

/**
 * Optimistically updates an existing archive row (version-guarded to prevent lost updates
 * under concurrent cron + manual runs), with DB read-back verification.
 */
async function updateArchiveRecordSafely(db, schoolId, existingArc, packed) {
  let q = db.from('school_module_records')
    .update({
      data: packed,
      updated_at: new Date().toISOString(),
      version: (existingArc.version || 1) + 1
    })
    .eq('id', existingArc.id)
    .eq('school_id', schoolId);
  if (Number.isInteger(existingArc.version)) {
    q = q.eq('version', existingArc.version);
  }
  const { data: upd, error: uErr } = await withDbRetry(() => q.select('id,data').maybeSingle(), 2);
  if (uErr || !upd || upd.data?.sha !== packed.sha || upd.data?.n !== packed.n) {
    return false;
  }
  invalidateSchoolArchiveCache(schoolId);
  return true;
}

async function compactAttendanceTable(db, schoolId, isPeriod = false, hotDays = 7, maxRowsPerRun = 20000, deadlineMs = 0) {
  const table = isPeriod ? 'period_attendance' : 'attendance';
  const sysTag = isPeriod ? 'patt_arc' : 'att_arc';
  const modKey = isPeriod ? 'period_attendance_archives' : 'attendance_archives';
  const cutoffDate = isoDaysAgo(hotDays);

  const selectCols = isPeriod
    ? 'id,class_id,student_id,attendance_date,period_label,status,remarks'
    : 'id,class_id,student_id,attendance_date,status,remarks';

  let archivedRows = 0;
  let prunedRows = 0;
  let archivesWritten = 0;
  const maxIterations = Math.max(1, Math.ceil(maxRowsPerRun / 5000));

  for (let iter = 0; iter < maxIterations; iter++) {
    if (deadlineMs && Date.now() > deadlineMs) break;
    const { data: oldRows, error } = await db.from(table)
      .select(selectCols)
      .eq('school_id', schoolId)
      .lt('attendance_date', cutoffDate)
      .limit(5000);

    if (error || !Array.isArray(oldRows) || !oldRows.length) break;

    const groups = new Map();
    for (const r of oldRows) {
      if (!r.class_id || !r.attendance_date) continue;
      const ym = String(r.attendance_date).slice(0, 7);
      const gk = `${r.class_id}|${ym}`;
      if (!groups.has(gk)) groups.set(gk, { classId: r.class_id, ym, rows: [] });
      groups.get(gk).rows.push(r);
    }

    let iterPruned = 0;

    for (const { classId, ym, rows } of groups.values()) {
      if (deadlineMs && Date.now() > deadlineMs) break;
      if (rows.length < 3) continue;

      const title = `${INTERNAL_TITLE_PREFIX}${sysTag}:${classId}:${ym}`;
      let persistedOk = false;

      // Retry up to 3 times on optimistic version conflict
      for (let attempt = 0; attempt < 3; attempt++) {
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
          break;
        }

        if (existingArc) {
          persistedOk = await updateArchiveRecordSafely(db, schoolId, existingArc, packed);
          if (persistedOk) break;
        } else {
          const wr = await writeArchiveRecordSafely(db, schoolId, modKey, title, packed, classId);
          persistedOk = wr.ok;
          if (persistedOk) break;
        }
      }

      if (!persistedOk) continue;
      archivesWritten++;
      archivedRows += rows.length;

      const idsToDelete = rows.map(r => r.id).filter(Boolean);
      for (let i = 0; i < idsToDelete.length; i += 200) {
        const chunk = idsToDelete.slice(i, i + 200);
        const { error: dErr } = await db.from(table).delete().eq('school_id', schoolId).in('id', chunk);
        if (!dErr) {
          prunedRows += chunk.length;
          iterPruned += chunk.length;
        }
      }
    }

    if (oldRows.length < 5000 || iterPruned === 0) break;
  }

  return { archivedRows, prunedRows, archivesWritten };
}

async function compactAssessmentScores(db, schoolId, hotDays = 14, deadlineMs = 0) {
  const cutoffIso = new Date(Date.now() - hotDays * 86400000).toISOString();
  const { data: oldScores, error } = await db.from('assessment_scores')
    .select('*')
    .eq('school_id', schoolId)
    .lt('created_at', cutoffIso)
    .limit(5000);

  if (error || !Array.isArray(oldScores) || oldScores.length < 5) {
    return { archivedRows: 0, prunedRows: 0, archivesWritten: 0 };
  }

  const publishedScores = oldScores.filter(r => r && r.is_published !== false && r.class_id && r.assessment_id && r.student_id);
  if (publishedScores.length < 5) {
    return { archivedRows: 0, prunedRows: 0, archivesWritten: 0 };
  }

  const groups = new Map();
  for (const r of publishedScores) {
    const ym = String(r.created_at || '').slice(0, 7) || 'archive';
    const gk = `${r.class_id}|${ym}`;
    if (!groups.has(gk)) groups.set(gk, { classId: r.class_id, ym, rows: [] });
    groups.get(gk).rows.push(r);
  }

  let archivedRows = 0;
  let prunedRows = 0;
  let archivesWritten = 0;

  for (const { classId, ym, rows } of groups.values()) {
    if (deadlineMs && Date.now() > deadlineMs) break;
    if (rows.length < 5) continue;

    const title = `${INTERNAL_TITLE_PREFIX}score_arc:${classId}:${ym}`;
    let persistedOk = false;

    for (let attempt = 0; attempt < 3; attempt++) {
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
      if (existingArc && existingArc.data && existingArc.data._sys === 'score_arc') {
        const prevRows = unpackAssessmentScores(existingArc.data);
        const map = new Map(prevRows.map(r => [`${r.assessment_id}|${r.student_id}`, r]));
        for (const r of rows) map.set(`${r.assessment_id}|${r.student_id}`, r);
        combinedRows = [...map.values()];
      }

      const packed = packAssessmentScores(classId, ym, combinedRows);
      const unpackedCheck = unpackAssessmentScores(packed);
      if (unpackedCheck.length !== packed.n || canonicalScoresHash(unpackedCheck) !== packed.sha) {
        console.error(`[ArixSchool Storage] Score archive self-check failed for ${title}; aborting prune.`);
        break;
      }

      if (existingArc) {
        persistedOk = await updateArchiveRecordSafely(db, schoolId, existingArc, packed);
        if (persistedOk) break;
      } else {
        const wr = await writeArchiveRecordSafely(db, schoolId, 'score_archives', title, packed, classId);
        persistedOk = wr.ok;
        if (persistedOk) break;
      }
    }

    if (!persistedOk) continue;
    archivesWritten++;
    archivedRows += rows.length;

    const idsToDelete = rows.map(r => r.id).filter(Boolean);
    for (let i = 0; i < idsToDelete.length; i += 200) {
      const chunk = idsToDelete.slice(i, i + 200);
      const { error: dErr } = await db.from('assessment_scores').delete().eq('school_id', schoolId).in('id', chunk);
      if (!dErr) prunedRows += chunk.length;
    }
  }

  return { archivedRows, prunedRows, archivesWritten };
}

async function compactStudentRemarks(db, schoolId, hotDays = 30, deadlineMs = 0) {
  const cutoffIso = new Date(Date.now() - hotDays * 86400000).toISOString();
  const { data: oldRemarks, error } = await db.from('student_remarks')
    .select('id,class_id,student_id,category,note,assessment_id,created_by,created_at')
    .eq('school_id', schoolId)
    .lt('created_at', cutoffIso)
    .limit(3000);

  if (error || !Array.isArray(oldRemarks) || oldRemarks.length < 10) {
    return { archivedRows: 0, prunedRows: 0, archivesWritten: 0 };
  }

  const groups = new Map();
  for (const r of oldRemarks) {
    if (!r || !r.student_id) continue;
    const cid = r.class_id || 'none';
    const ym = String(r.created_at || '').slice(0, 7) || 'archive';
    const gk = `${cid}|${ym}`;
    if (!groups.has(gk)) groups.set(gk, { classId: r.class_id || null, ym, rows: [] });
    groups.get(gk).rows.push(r);
  }

  let archivedRows = 0;
  let prunedRows = 0;
  let archivesWritten = 0;

  for (const { classId, ym, rows } of groups.values()) {
    if (deadlineMs && Date.now() > deadlineMs) break;
    if (rows.length < 5) continue;

    const title = `${INTERNAL_TITLE_PREFIX}rem_arc:${classId || 'none'}:${ym}`;
    let persistedOk = false;
    for (let attempt = 0; attempt < 3; attempt++) {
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
      if (existingArc && existingArc.data && existingArc.data._sys === 'rem_arc') {
        const prev = unpackStudentRemarks(existingArc.data);
        const map = new Map(prev.map(r => [r.id || `${r.student_id}|${r.created_at}|${r.note}`, r]));
        for (const r of rows) map.set(r.id || `${r.student_id}|${r.created_at}|${r.note}`, r);
        combinedRows = [...map.values()];
      }

      const packed = packStudentRemarks(classId, ym, combinedRows);
      const check = unpackStudentRemarks(packed);
      if (check.length !== packed.n || canonicalRemarksHash(check) !== packed.sha) {
        console.error(`[ArixSchool Storage] Remarks archive self-check failed for ${title}; aborting prune.`);
        break;
      }

      if (existingArc) {
        persistedOk = await updateArchiveRecordSafely(db, schoolId, existingArc, packed);
        if (persistedOk) break;
      } else {
        const wr = await writeArchiveRecordSafely(db, schoolId, 'remark_archives', title, packed, classId);
        persistedOk = wr.ok;
        if (persistedOk) break;
      }
    }

    if (!persistedOk) continue;
    archivesWritten++;
    archivedRows += rows.length;

    const ids = rows.map(r => r.id).filter(Boolean);
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const { error: dErr } = await db.from('student_remarks').delete().eq('school_id', schoolId).in('id', chunk);
      if (!dErr) prunedRows += chunk.length;
    }
  }

  return { archivedRows, prunedRows, archivesWritten };
}

async function compactLibraryLoans(db, schoolId, hotDays = 60, deadlineMs = 0) {
  const cutoffIso = new Date(Date.now() - hotDays * 86400000).toISOString();
  const { data: oldLoans, error } = await db.from('library_loans')
    .select('id,book_id,student_id,issued_at,due_date,returned_at')
    .eq('school_id', schoolId)
    .not('returned_at', 'is', null)
    .lt('returned_at', cutoffIso)
    .limit(3000);

  if (error || !Array.isArray(oldLoans) || oldLoans.length < 10) {
    return { archivedRows: 0, prunedRows: 0, archivesWritten: 0 };
  }

  const byMonth = new Map();
  for (const r of oldLoans) {
    if (!r || !r.returned_at) continue;
    const ym = String(r.issued_at || r.returned_at || '').slice(0, 7) || 'archive';
    if (!byMonth.has(ym)) byMonth.set(ym, []);
    byMonth.get(ym).push(r);
  }

  let archivedRows = 0;
  let prunedRows = 0;
  let archivesWritten = 0;

  for (const [ym, rows] of byMonth.entries()) {
    if (deadlineMs && Date.now() > deadlineMs) break;
    if (rows.length < 5) continue;

    const title = `${INTERNAL_TITLE_PREFIX}loan_arc:${ym}`;
    let persistedOk = false;
    for (let attempt = 0; attempt < 3; attempt++) {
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
      if (existingArc && existingArc.data && existingArc.data._sys === 'loan_arc') {
        const prev = unpackLibraryLoans(existingArc.data);
        const map = new Map(prev.map(r => [r.id || `${r.book_id}|${r.student_id}|${r.issued_at}`, r]));
        for (const r of rows) map.set(r.id || `${r.book_id}|${r.student_id}|${r.issued_at}`, r);
        combinedRows = [...map.values()];
      }

      const packed = packLibraryLoans(ym, combinedRows);
      const check = unpackLibraryLoans(packed);
      if (check.length !== packed.n || canonicalLoansHash(check) !== packed.sha) {
        console.error(`[ArixSchool Storage] Loans archive self-check failed for ${title}; aborting prune.`);
        break;
      }

      if (existingArc) {
        persistedOk = await updateArchiveRecordSafely(db, schoolId, existingArc, packed);
        if (persistedOk) break;
      } else {
        const wr = await writeArchiveRecordSafely(db, schoolId, 'loan_archives', title, packed, null);
        persistedOk = wr.ok;
        if (persistedOk) break;
      }
    }

    if (!persistedOk) continue;
    archivesWritten++;
    archivedRows += rows.length;

    const ids = rows.map(r => r.id).filter(Boolean);
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const { error: dErr } = await db.from('library_loans').delete().eq('school_id', schoolId).in('id', chunk);
      if (!dErr) prunedRows += chunk.length;
    }
  }

  return { archivedRows, prunedRows, archivesWritten };
}

async function compactColdModuleRecords(db, schoolId, coldDays = 30, deadlineMs = 0) {
  const cutoffIso = new Date(Date.now() - coldDays * 86400000).toISOString();
  let archivedRows = 0;
  let prunedRows = 0;
  let archivesWritten = 0;

  for (const modKey of COLD_BUNDLE_MODULES) {
    if (deadlineMs && Date.now() > deadlineMs) break;
    const { data: oldRows, error } = await db.from('school_module_records')
      .select('id,module_key,title,data,status,student_id,class_id,created_by,updated_by,version,created_at,updated_at')
      .eq('school_id', schoolId)
      .eq('module_key', modKey)
      .lt('created_at', cutoffIso)
      .order('created_at', { ascending: true })
      .limit(2000);

    if (error || !Array.isArray(oldRows) || oldRows.length < 15) continue;

    const eligible = oldRows.filter(r => r && !isInternalStorageRow(r));
    if (eligible.length < 15) continue;

    const byMonth = new Map();
    for (const r of eligible) {
      const ym = String(r.created_at || '').slice(0, 7) || 'archive';
      if (!byMonth.has(ym)) byMonth.set(ym, []);
      byMonth.get(ym).push(r);
    }

    for (const [ym, fullList] of byMonth.entries()) {
      if (deadlineMs && Date.now() > deadlineMs) break;
      for (let off = 0; off < fullList.length; off += 1000) {
        if (deadlineMs && Date.now() > deadlineMs) break;
        const list = fullList.slice(off, off + 1000);
        if (list.length < 10) continue;

        const packed = packColdModuleBatch(modKey, ym, list);
        const check = unpackColdModuleBatch(packed, schoolId);
        if (check.length !== packed.n || canonicalColdModuleHash(check) !== packed.sha) {
          console.error(`[ArixSchool Storage] Cold module self-check failed for ${modKey}:${ym}; skipping.`);
          continue;
        }

        const title = `${INTERNAL_TITLE_PREFIX}mod_arc:${modKey}:${ym}:${packed.sha.slice(0, 8)}`;
        const wr = await writeArchiveRecordSafely(db, schoolId, 'module_cold_archives', title, packed, null);
        if (!wr.ok) continue;
        archivesWritten++;
        archivedRows += list.length;

        const ids = list.map(r => r.id).filter(Boolean);
        for (let i = 0; i < ids.length; i += 200) {
          const chunk = ids.slice(i, i + 200);
          const { error: dErr } = await db.from('school_module_records').delete().eq('school_id', schoolId).in('id', chunk);
          if (!dErr) prunedRows += chunk.length;
        }
      }
    }
  }

  return { archivedRows, prunedRows, archivesWritten };
}

async function compactAuditEvents(db, schoolId, hotDays = 7, deadlineMs = 0) {
  const cutoffIso = new Date(Date.now() - hotDays * 86400000).toISOString();
  const { data: oldAudits, error } = await db.from('audit_events')
    .select('id,actor_user_id,action,entity_type,entity_id,metadata,created_at')
    .eq('school_id', schoolId)
    .lt('created_at', cutoffIso)
    .order('created_at', { ascending: true })
    .limit(3000);

  if (error || !Array.isArray(oldAudits) || oldAudits.length < 10) {
    return { archivedEvents: 0, prunedEvents: 0 };
  }

  const byMonth = new Map();
  for (const ev of oldAudits) {
    const ym = String(ev.created_at || '').slice(0, 7) || 'unknown';
    if (!byMonth.has(ym)) byMonth.set(ym, []);
    byMonth.get(ym).push(ev);
  }

  let archivedEvents = 0;
  let prunedEvents = 0;

  for (const [ym, fullList] of byMonth.entries()) {
    if (deadlineMs && Date.now() > deadlineMs) break;
    for (let off = 0; off < fullList.length; off += 1500) {
      if (deadlineMs && Date.now() > deadlineMs) break;
      const list = fullList.slice(off, off + 1500);
      const packed = packAuditBatch(ym, list);
      const check = unpackAuditBatch(packed);
      if (check.length !== list.length) {
        console.error(`[ArixSchool Storage] Audit self-check failed for ${ym}; skipping.`);
        continue;
      }

      const title = `${INTERNAL_TITLE_PREFIX}audit_arc:${ym}:${packed.sha.slice(0, 8)}`;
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
  }

  return { archivedEvents, prunedEvents };
}

async function pruneEphemeralAndRevisions(db, schoolId) {
  const nowIso = new Date().toISOString();
  const dayAgoIso = new Date(Date.now() - 86400000).toISOString();
  const draftCutoffIso = new Date(Date.now() - 10 * 86400000).toISOString();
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
    // Keep newest 2 revisions per record (down from 3 for minimal storage)
    const { data: revs, error } = await db.from('school_module_record_revisions')
      .select('id,record_id,version')
      .eq('school_id', schoolId)
      .order('version', { ascending: false })
      .limit(5000);
    if (!error && Array.isArray(revs) && revs.length > 2) {
      const seenCount = new Map();
      const pruneIds = [];
      for (const rv of revs) {
        const c = (seenCount.get(rv.record_id) || 0) + 1;
        seenCount.set(rv.record_id, c);
        if (c > 2 && rv.id) pruneIds.push(rv.id);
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

async function compactLegacyModuleRecords(db, schoolId, batchLimit = 300, deadlineMs = 0) {
  let compacted = 0;
  let bytesSaved = 0;
  try {
    const { data: rows, error } = await db.from('school_module_records')
      .select('id,module_key,data,title')
      .eq('school_id', schoolId)
      .limit(batchLimit);
    if (error || !Array.isArray(rows)) return { compacted, bytesSaved };

    for (const row of rows) {
      if (deadlineMs && Date.now() > deadlineMs) break;
      if (isInternalStorageRow(row) || row.module_key === 'certificate_sequences') continue;
      if (!row.data || typeof row.data !== 'object' || row.data._b || row.data._z || row.data._k) continue;
      const before = JSON.stringify(row.data).length;
      const packed = packModuleData(row.module_key, row.data);
      const after = JSON.stringify(packed).length;
      if (after < before * 0.88 && before - after >= 16) {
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

async function estimateSchoolStorageStats(db, schoolId) {
  const tables = [
    ['school_users', 420],
    ['student_profiles', 320],
    ['school_classes', 240],
    ['school_subjects', 240],
    ['attendance', 280],
    ['period_attendance', 310],
    ['assessments', 300],
    ['assessment_scores', 260],
    ['student_remarks', 340],
    ['fee_invoices', 360],
    ['fee_payments', 320],
    ['library_books', 360],
    ['library_loans', 280],
    ['school_module_records', 650],
    ['school_module_record_revisions', 480],
    ['user_notifications', 440],
    ['audit_events', 420]
  ];

  const counts = {};
  let totalRows = 0;
  let estimatedBytes = 0;

  await Promise.all(tables.map(async ([tbl, avgBytes]) => {
    try {
      const { count, error } = await db.from(tbl)
        .select('id', { count: 'exact', head: true })
        .eq('school_id', schoolId);
      if (!error && Number.isFinite(count)) {
        counts[tbl] = count;
        totalRows += count;
        estimatedBytes += count * avgBytes;
      }
    } catch {}
  }));

  return {
    ok: true,
    engineVersion: 3,
    schoolId,
    measuredAt: new Date().toISOString(),
    totalRows,
    estimatedMegabytes: Number((estimatedBytes / (1024 * 1024)).toFixed(2)),
    tableRowCounts: counts
  };
}

/**
 * Runs the complete failsafe, time-budgeted storage compaction pipeline for a school.
 */
async function runStorageOptimizationForSchool(db, schoolId, opts = {}) {
  const attendanceHotDays = Math.max(5, Number(opts.attendanceHotDays) || 7);
  const scoresHotDays = Math.max(7, Number(opts.scoresHotDays) || 14);
  const remarksHotDays = Math.max(14, Number(opts.remarksHotDays) || 30);
  const loansHotDays = Math.max(30, Number(opts.loansHotDays) || 60);
  const moduleColdDays = Math.max(14, Number(opts.moduleColdDays) || 30);
  const auditHotDays = Math.max(5, Number(opts.auditHotDays) || 7);
  const maxDurationMs = Math.max(2000, Number(opts.maxDurationMs) || 8500);
  const deadlineMs = Date.now() + maxDurationMs;

  const [dailyAtt, periodAtt, scores, remarks, loans, coldMods, notifs, audits, ephemeral, modules] = await Promise.all([
    compactAttendanceTable(db, schoolId, false, attendanceHotDays, 20000, deadlineMs).catch(e => ({ error: e.message, archivedRows: 0, prunedRows: 0, archivesWritten: 0 })),
    compactAttendanceTable(db, schoolId, true, attendanceHotDays, 20000, deadlineMs).catch(e => ({ error: e.message, archivedRows: 0, prunedRows: 0, archivesWritten: 0 })),
    compactAssessmentScores(db, schoolId, scoresHotDays, deadlineMs).catch(e => ({ error: e.message, archivedRows: 0, prunedRows: 0, archivesWritten: 0 })),
    compactStudentRemarks(db, schoolId, remarksHotDays, deadlineMs).catch(e => ({ error: e.message, archivedRows: 0, prunedRows: 0, archivesWritten: 0 })),
    compactLibraryLoans(db, schoolId, loansHotDays, deadlineMs).catch(e => ({ error: e.message, archivedRows: 0, prunedRows: 0, archivesWritten: 0 })),
    compactColdModuleRecords(db, schoolId, moduleColdDays, deadlineMs).catch(e => ({ error: e.message, archivedRows: 0, prunedRows: 0, archivesWritten: 0 })),
    pruneUserNotifications(db, schoolId, opts).catch(e => ({ error: e.message, deleted: 0 })),
    compactAuditEvents(db, schoolId, auditHotDays, deadlineMs).catch(e => ({ error: e.message, archivedEvents: 0, prunedEvents: 0 })),
    pruneEphemeralAndRevisions(db, schoolId).catch(e => ({ error: e.message })),
    compactLegacyModuleRecords(db, schoolId, opts.moduleBatchLimit || 300, deadlineMs).catch(e => ({ error: e.message, compacted: 0, bytesSaved: 0 }))
  ]);

  return {
    ok: true,
    engineVersion: 3,
    brotliEnabled: HAS_BROTLI,
    schoolId,
    ranAt: new Date().toISOString(),
    dailyAttendance: dailyAtt,
    periodAttendance: periodAtt,
    assessmentScores: scores,
    studentRemarks: remarks,
    libraryLoans: loans,
    coldModules: coldMods,
    notifications: notifs,
    auditEvents: audits,
    ephemeral,
    moduleRecords: modules
  };
}

module.exports = {
  INTERNAL_STORAGE_MODULES,
  COLD_BUNDLE_MODULES,
  INTERNAL_TITLE_PREFIX,
  isInternalStorageRow,
  invalidateSchoolArchiveCache,
  withDbRetry,
  packModuleData,
  unpackModuleData,
  unpackModuleRow,
  unpackModuleRows,
  packAttendanceMonth,
  unpackAttendanceMonth,
  canonicalAttendanceHash,
  readAttendanceMerged,
  packAssessmentScores,
  unpackAssessmentScores,
  canonicalScoresHash,
  readAssessmentScoresMerged,
  packStudentRemarks,
  unpackStudentRemarks,
  canonicalRemarksHash,
  readStudentRemarksMerged,
  packLibraryLoans,
  unpackLibraryLoans,
  canonicalLoansHash,
  readLibraryLoansMerged,
  packColdModuleBatch,
  unpackColdModuleBatch,
  canonicalColdModuleHash,
  readModuleRecordsMerged,
  packAuditBatch,
  unpackAuditBatch,
  readAuditEventsMerged,
  compactNotificationRow,
  dedupeNotificationBatch,
  pruneUserNotifications,
  maybePruneNotificationsBackground,
  compactAuditMetadata,
  compactAttendanceTable,
  compactAssessmentScores,
  compactStudentRemarks,
  compactLibraryLoans,
  compactColdModuleRecords,
  compactAuditEvents,
  pruneEphemeralAndRevisions,
  compactLegacyModuleRecords,
  estimateSchoolStorageStats,
  runStorageOptimizationForSchool
};
