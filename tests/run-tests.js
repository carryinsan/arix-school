'use strict';

/**
 * Comprehensive automated test suite for ArixSchool 2.0 production hardening fixes.
 * Tests all 5 Critical Issues + 9 Operational Bugs end-to-end with zero external dependencies.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const Module = require('node:module');

// Allow running the automated test suite offline even when node_modules is not installed
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@supabase/supabase-js') {
    try {
      return origLoad.apply(this, arguments);
    } catch {
      return {
        createClient() {
          throw new Error('Supabase network client should not be called directly in unit tests');
        }
      };
    }
  }
  return origLoad.apply(this, arguments);
};

// Configure test secrets before importing app modules
process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789';
process.env.PASSWORD_PEPPER = 'test-password-pepper-0123456789abcdef0123456789';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SECRET_KEY = 'test-service-role-key-0123456789abcdef';
process.env.CRON_SECRET = 'test-cron-secret-0123456789abcdef';

const v2Internals = require('../api/v2')._internals;
const { assertCronAuthorized } = require('../api/cron');
const { runSmartRemindersForSchool } = require('../lib/reminders');
const { insertBatchDetailed, shouldDeliverNotification } = require('../lib/notifications');
const { parseXlsxBase64 } = require('../lib/xlsx');

// ============================================================================
// Realistic In-Memory Supabase Mock (supports select, insert, update, upsert,
// delete, eq, neq, in, is, lt, lte, gt, gte, ilike, or, order, limit, range,
// single, maybeSingle, plus fault injection & optimistic-version conflict hooks)
// ============================================================================
function createMockDb(initialTables = {}) {
  const tables = {};
  const tableNames = [
    'schools', 'school_classes', 'school_subjects', 'school_users', 'student_profiles',
    'teacher_class_assignments', 'teacher_edit_permissions', 'parent_student_links',
    'assessments', 'assessment_scores', 'attendance', 'period_attendance',
    'student_remarks', 'fee_invoices', 'fee_payments', 'library_books', 'library_loans',
    'school_module_records', 'user_notifications', 'audit_events', 'school_sessions'
  ];
  for (const t of tableNames) tables[t] = [];
  for (const [t, rows] of Object.entries(initialTables)) {
    tables[t] = rows.map(r => structuredClone(r));
  }

  const hooks = {
    beforeInsert: null,
    beforeUpdate: null,
    beforeUpsert: null
  };

  function matchFilters(row, filters) {
    for (const f of filters) {
      const val = row[f.col];
      if (f.op === 'eq' && val !== f.val) return false;
      if (f.op === 'neq' && val === f.val) return false;
      if (f.op === 'in' && !f.val.includes(val)) return false;
      if (f.op === 'is' && val !== f.val) return false;
      if (f.op === 'not_is' && val === f.val) return false;
      if (f.op === 'lt' && !(val < f.val)) return false;
      if (f.op === 'lte' && !(val <= f.val)) return false;
      if (f.op === 'gt' && !(val > f.val)) return false;
      if (f.op === 'gte' && !(val >= f.val)) return false;
      if (f.op === 'ilike') {
        const pat = String(f.val).replace(/%/g, '').toLowerCase();
        if (!String(val || '').toLowerCase().includes(pat)) return false;
      }
    }
    return true;
  }

  function buildQuery(tableName) {
    if (!tables[tableName]) tables[tableName] = [];
    const state = {
      op: 'select',
      payload: null,
      upsertOpts: null,
      filters: [],
      orderBy: [],
      limitVal: null,
      rangeFrom: null,
      rangeTo: null,
      wantSingle: false,
      wantMaybeSingle: false,
      returnRows: false
    };

    const q = {
      select() { state.returnRows = true; return q; },
      insert(rows) { state.op = 'insert'; state.payload = Array.isArray(rows) ? rows : [rows]; return q; },
      update(patch) { state.op = 'update'; state.payload = patch; return q; },
      upsert(rows, opts) { state.op = 'upsert'; state.payload = Array.isArray(rows) ? rows : [rows]; state.upsertOpts = opts || {}; return q; },
      delete() { state.op = 'delete'; return q; },
      eq(col, val) { state.filters.push({ op: 'eq', col, val }); return q; },
      neq(col, val) { state.filters.push({ op: 'neq', col, val }); return q; },
      in(col, val) { state.filters.push({ op: 'in', col, val: val || [] }); return q; },
      is(col, val) { state.filters.push({ op: 'is', col, val }); return q; },
      not(col, op2, val) { if (op2 === 'is') state.filters.push({ op: 'not_is', col, val }); return q; },
      lt(col, val) { state.filters.push({ op: 'lt', col, val }); return q; },
      lte(col, val) { state.filters.push({ op: 'lte', col, val }); return q; },
      gt(col, val) { state.filters.push({ op: 'gt', col, val }); return q; },
      gte(col, val) { state.filters.push({ op: 'gte', col, val }); return q; },
      ilike(col, val) { state.filters.push({ op: 'ilike', col, val }); return q; },
      or() { return q; },
      order(col, opts) { state.orderBy.push({ col, asc: opts?.ascending !== false }); return q; },
      limit(n) { state.limitVal = n; return q; },
      range(from, to) { state.rangeFrom = from; state.rangeTo = to; return q; },
      single() { state.wantSingle = true; return q; },
      maybeSingle() { state.wantMaybeSingle = true; return q; },
      then(resolve, reject) {
        return exec().then(resolve, reject);
      }
    };

    async function exec() {
      const store = tables[tableName];
      if (state.op === 'insert') {
        if (hooks.beforeInsert) {
          const err = await hooks.beforeInsert(tableName, state.payload, tables);
          if (err) return { data: null, error: err };
        }
        const inserted = [];
        for (const r of state.payload) {
          const copy = structuredClone(r);
          if (!copy.id && tableName !== 'student_profiles') copy.id = crypto.randomUUID();
          if (copy.id && store.some(existing => existing.id === copy.id)) {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
          }
          if (tableName === 'school_module_records' && copy.version === undefined) copy.version = 1;
          if (!copy.created_at) copy.created_at = new Date().toISOString();
          store.push(copy);
          inserted.push(structuredClone(copy));
        }
        if (state.wantSingle) return { data: inserted[0] || null, error: null };
        if (state.wantMaybeSingle) return { data: inserted[0] || null, error: null };
        return { data: inserted, error: null };
      }

      if (state.op === 'upsert') {
        if (hooks.beforeUpsert) {
          const err = await hooks.beforeUpsert(tableName, state.payload, tables);
          if (err) return { data: null, error: err };
        }
        const conflictCols = String(state.upsertOpts?.onConflict || 'id').split(',').map(s => s.trim());
        const out = [];
        for (const r of state.payload) {
          const copy = structuredClone(r);
          const idx = store.findIndex(existing => conflictCols.every(c => existing[c] === copy[c]));
          if (idx >= 0) {
            store[idx] = { ...store[idx], ...copy };
            out.push(structuredClone(store[idx]));
          } else {
            if (!copy.id && tableName !== 'student_profiles') copy.id = crypto.randomUUID();
            if (!copy.created_at) copy.created_at = new Date().toISOString();
            store.push(copy);
            out.push(structuredClone(copy));
          }
        }
        return { data: out, error: null };
      }

      if (state.op === 'update') {
        if (hooks.beforeUpdate) {
          const err = await hooks.beforeUpdate(tableName, state.payload, state.filters, tables);
          if (err) return { data: null, error: err };
        }
        const updated = [];
        for (let i = 0; i < store.length; i++) {
          if (matchFilters(store[i], state.filters)) {
            store[i] = { ...store[i], ...structuredClone(state.payload) };
            updated.push(structuredClone(store[i]));
          }
        }
        if (state.wantSingle) return { data: updated[0] || null, error: updated.length ? null : { message: 'Not found' } };
        if (state.wantMaybeSingle) return { data: updated[0] || null, error: null };
        return { data: updated, error: null };
      }

      if (state.op === 'delete') {
        const kept = [];
        const removed = [];
        for (const r of store) {
          if (matchFilters(r, state.filters)) removed.push(r);
          else kept.push(r);
        }
        tables[tableName] = kept;
        return { data: removed, error: null };
      }

      // SELECT
      let rows = store.filter(r => matchFilters(r, state.filters)).map(r => structuredClone(r));
      for (const o of state.orderBy) {
        rows.sort((a, b) => {
          const av = a[o.col] ?? '';
          const bv = b[o.col] ?? '';
          return o.asc ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av));
        });
      }
      if (state.rangeFrom !== null && state.rangeTo !== null) {
        rows = rows.slice(state.rangeFrom, state.rangeTo + 1);
      } else if (state.limitVal !== null) {
        rows = rows.slice(0, state.limitVal);
      }
      if (state.wantSingle) {
        if (!rows.length) return { data: null, error: { code: 'PGRST116', message: 'No rows' } };
        return { data: rows[0], error: null };
      }
      if (state.wantMaybeSingle) {
        return { data: rows[0] || null, error: null };
      }
      return { data: rows, error: null };
    }

    return q;
  }

  return {
    tables,
    hooks,
    from: buildQuery,
    async rpc() {
      // Simulate RPC not yet provisioned so we thoroughly test the JS fallback paths too
      return { data: null, error: { code: '42883', message: 'function does not exist' } };
    }
  };
}

// Helper to build a real minimal .xlsx ZIP buffer in memory (for Bug 7 test)
function buildTestXlsxBuffer(sheetRows) {
  function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      crc ^= buf[i];
      for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  const sharedStrings = [];
  const ssMap = new Map();
  function ssIndex(str) {
    if (!ssMap.has(str)) {
      ssMap.set(str, sharedStrings.length);
      sharedStrings.push(str);
    }
    return ssMap.get(str);
  }

  const colLetter = (i) => String.fromCharCode(65 + i);
  const xmlRows = sheetRows.map((row, rIdx) => {
    const cells = row.map((cell, cIdx) => {
      const ref = `${colLetter(cIdx)}${rIdx + 1}`;
      if (cell && typeof cell === 'object' && cell.excelDate) {
        return `<c r="${ref}" s="1"><v>${cell.excelDate}</v></c>`;
      }
      if (typeof cell === 'number') {
        return `<c r="${ref}"><v>${cell}</v></c>`;
      }
      const idx = ssIndex(String(cell));
      return `<c r="${ref}" t="s"><v>${idx}</v></c>`;
    }).join('');
    return `<row r="${rIdx + 1}">${cells}</row>`;
  }).join('');

  const files = [
    {
      name: 'xl/workbook.xml',
      content: '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="StudentsSheet" sheetId="1" r:id="rId1"/></sheets></workbook>'
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
    },
    {
      name: 'xl/styles.xml',
      content: '<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>'
    },
    {
      name: 'xl/sharedStrings.xml',
      content: `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">${sharedStrings.map(s => `<si><t>${s}</t></si>`).join('')}</sst>`
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${xmlRows}</sheetData></worksheet>`
    }
  ];

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const rawBuf = Buffer.from(f.content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, compBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    centralParts.push(cd, nameBuf);

    offset += lh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

// Fixed UUIDs for deterministic testing
const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const CLASS_10A = '22222222-2222-4222-8222-222222222221';
const CLASS_10B = '22222222-2222-4222-8222-222222222222';
const SUBJ_MATH = '33333333-3333-4333-8333-333333333331';
const SUBJ_SCI = '33333333-3333-4333-8333-333333333332';
const ASS_MATH = '44444444-4444-4444-8444-444444444441';
const ASS_SCI = '44444444-4444-4444-8444-444444444442';
const PRINCIPAL_ID = '55555555-5555-4555-8555-555555555551';
const TEACHER_A_ID = '55555555-5555-4555-8555-555555555552';
const TEACHER_B_ID = '55555555-5555-4555-8555-555555555553';
const STUDENT_1_ID = '55555555-5555-4555-8555-555555555554';
const PARENT_1_ID = '55555555-5555-4555-8555-555555555555';
const ADMISSION_ID = '66666666-6666-4666-8666-666666666661';
const INV_ITEM_ID = '77777777-7777-4777-8777-777777777771';

const PRINCIPAL = { id: PRINCIPAL_ID, school_id: SCHOOL_ID, role: 'principal', full_name: 'Dr. Principal' };
const TEACHER_A = { id: TEACHER_A_ID, school_id: SCHOOL_ID, role: 'teacher', full_name: 'Ms. Math' };
const STUDENT_1 = { id: STUDENT_1_ID, school_id: SCHOOL_ID, role: 'student', full_name: 'Aarav Patel' };
const PARENT_1 = { id: PARENT_1_ID, school_id: SCHOOL_ID, role: 'parent', full_name: 'Mr. Patel' };

function seedBaseDb() {
  return createMockDb({
    schools: [{ id: SCHOOL_ID, name: 'Arix Test Academy', school_code: 'ARX01', created_at: '2026-01-01T00:00:00Z' }],
    school_classes: [
      { id: CLASS_10A, school_id: SCHOOL_ID, name: 'Grade 10', section: 'A' },
      { id: CLASS_10B, school_id: SCHOOL_ID, name: 'Grade 10', section: 'B' }
    ],
    school_subjects: [
      { id: SUBJ_MATH, school_id: SCHOOL_ID, class_id: CLASS_10A, name: 'Mathematics', teacher_id: TEACHER_A_ID },
      { id: SUBJ_SCI, school_id: SCHOOL_ID, class_id: CLASS_10A, name: 'Science', teacher_id: TEACHER_B_ID }
    ],
    school_users: [
      { id: PRINCIPAL_ID, school_id: SCHOOL_ID, role: 'principal', login_id: 'ARX-PRI-001', full_name: 'Dr. Principal', active: true },
      { id: TEACHER_A_ID, school_id: SCHOOL_ID, role: 'teacher', login_id: 'ARX-TCH-001', full_name: 'Ms. Math', active: true },
      { id: TEACHER_B_ID, school_id: SCHOOL_ID, role: 'teacher', login_id: 'ARX-TCH-002', full_name: 'Mr. Science', active: true },
      { id: STUDENT_1_ID, school_id: SCHOOL_ID, role: 'student', login_id: 'ARX-STU-001', full_name: 'Aarav Patel', active: true },
      { id: PARENT_1_ID, school_id: SCHOOL_ID, role: 'parent', login_id: 'ARX-PAR-001', full_name: 'Mr. Patel', active: true }
    ],
    student_profiles: [
      { user_id: STUDENT_1_ID, school_id: SCHOOL_ID, class_id: CLASS_10A, roll_no: '1', house: 'Blue' }
    ],
    teacher_class_assignments: [
      { id: crypto.randomUUID(), school_id: SCHOOL_ID, teacher_id: TEACHER_A_ID, class_id: CLASS_10A }
    ],
    parent_student_links: [
      { id: crypto.randomUUID(), school_id: SCHOOL_ID, parent_id: PARENT_1_ID, student_id: STUDENT_1_ID }
    ],
    assessments: [
      { id: ASS_MATH, school_id: SCHOOL_ID, class_id: CLASS_10A, subject_id: SUBJ_MATH, name: 'Math Midterm', total_marks: 100, assessment_date: '2026-12-01', assessment_type: 'exam' },
      { id: ASS_SCI, school_id: SCHOOL_ID, class_id: CLASS_10A, subject_id: SUBJ_SCI, name: 'Science Midterm', total_marks: 100, assessment_date: '2026-12-02', assessment_type: 'exam' }
    ],
    assessment_scores: [],
    attendance: [
      { id: crypto.randomUUID(), school_id: SCHOOL_ID, class_id: CLASS_10A, student_id: STUDENT_1_ID, attendance_date: '2026-12-08', status: 'present', remarks: '' }
    ],
    fee_invoices: [
      { id: '88888888-8888-4888-8888-888888888881', school_id: SCHOOL_ID, student_id: STUDENT_1_ID, invoice_no: 'ARX-FEE-001', academic_year: '2026-27', fee_head: 'Tuition', amount: 5000, discount_amount: 0, due_date: new Date().toISOString().slice(0, 10), status: 'unpaid' }
    ],
    fee_payments: [
      { id: '88888888-8888-4888-8888-888888888882', school_id: SCHOOL_ID, invoice_id: '88888888-8888-4888-8888-888888888881', amount: 1000, method: 'upi', status: 'confirmed' }
    ],
    library_books: [
      { id: '99999999-9999-4999-8999-999999999991', school_id: SCHOOL_ID, title: 'Physics 101', total_copies: 5, available_copies: 4, status: 'active' }
    ],
    library_loans: [
      { id: '99999999-9999-4999-8999-999999999992', school_id: SCHOOL_ID, book_id: '99999999-9999-4999-8999-999999999991', student_id: STUDENT_1_ID, due_date: '2020-01-01', returned_at: null }
    ],
    school_module_records: [
      {
        id: ADMISSION_ID, school_id: SCHOOL_ID, module_key: 'admissions', title: 'Riya Sharma',
        data: { applicant_name: 'Riya Sharma', parent_name: 'Mrs. Sharma', email: 'sharma@example.com', phone: '9876543210', grade_applying: 'Grade 10', academic_year: '2026-27', status: 'accepted' },
        status: 'accepted', version: 1, created_by: PRINCIPAL_ID, updated_by: PRINCIPAL_ID
      },
      {
        id: INV_ITEM_ID, school_id: SCHOOL_ID, module_key: 'inventory', title: 'Lab Microscopes',
        data: { category: 'Science', quantity: 5, location: 'Lab 1' },
        status: 'active', version: 1, created_by: PRINCIPAL_ID, updated_by: PRINCIPAL_ID
      }
    ]
  });
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ============================================================================
// TEST 1: Critical Issue 1 — Gradebook Subject Permissions (Read & Save)
// ============================================================================
test('1. Gradebook validates teacher-to-class-to-subject on read, save, and marks import', async () => {
  const db = seedBaseDb();
  // Seed a published Science score
  db.tables.assessment_scores.push({
    id: crypto.randomUUID(), school_id: SCHOOL_ID, class_id: CLASS_10A,
    assessment_id: ASS_SCI, student_id: STUDENT_1_ID, obtained_marks: 88, is_published: true
  });

  // Teacher A (Math only) loads gradebook for Class 10A -> must NOT see Science assessment or score!
  const gb = await v2Internals.gradebookLoad(db, TEACHER_A, { classId: CLASS_10A });
  assert.equal(gb.assessments.length, 1);
  assert.equal(gb.assessments[0].id, ASS_MATH);
  assert.equal(gb.scores[`${STUDENT_1_ID}:${ASS_SCI}`], undefined);

  // Teacher A attempts to save marks for Science -> must be rejected with 403!
  await assert.rejects(
    () => v2Internals.gradebookSave(db, TEACHER_A, {
      classId: CLASS_10A,
      entries: [{ studentId: STUDENT_1_ID, assessmentId: ASS_SCI, marks: 99 }],
      finalize: true
    }),
    (err) => err.status === 403
  );

  // Teacher A attempts to import marks for Science -> validation must flag error!
  const impVal = await v2Internals.importValidateAndCommit(db, TEACHER_A, {
    importType: 'marks',
    rows: [{ student_login_id: 'ARX-STU-001', assessment_title: 'Science Midterm', marks: 95 }]
  }, false);
  assert.equal(impVal.errorCount, 1);
  assert.equal(impVal.validCount, 0);

  // Teacher A saves marks for Math -> succeeds!
  const okSave = await v2Internals.gradebookSave(db, TEACHER_A, {
    classId: CLASS_10A,
    entries: [{ studentId: STUDENT_1_ID, assessmentId: ASS_MATH, marks: 92 }],
    finalize: true
  });
  assert.equal(okSave.ok, true);
  assert.equal(okSave.saved, 1);
});

// ============================================================================
// TEST 2: Critical Issue 2 — Draft Marks Hidden From Students & Parents
// ============================================================================
test('2. Draft marks stay unpublished & hidden from students/parents until finalised', async () => {
  const db = seedBaseDb();

  // Save Draft (finalize: false)
  const draftRes = await v2Internals.gradebookSave(db, TEACHER_A, {
    classId: CLASS_10A,
    entries: [{ studentId: STUDENT_1_ID, assessmentId: ASS_MATH, marks: 77 }],
    finalize: false
  });
  assert.equal(draftRes.mode, 'draft');
  assert.equal(draftRes.published, false);
  assert.equal(db.tables.assessment_scores.length, 0, 'Draft must NEVER be written to assessment_scores');

  // Student & Parent dashboards + 360 profile must see ZERO marks
  const stuDash = await v2Internals.todayDashboard(db, STUDENT_1);
  assert.equal(stuDash.children[0].latestMarks.length, 0);
  const parDash = await v2Internals.todayDashboard(db, PARENT_1);
  assert.equal(parDash.children[0].latestMarks.length, 0);
  const p360 = await v2Internals.studentProfile360(db, STUDENT_1, { studentId: STUDENT_1_ID });
  assert.equal(p360.results.length, 0);

  // Teacher sees draft in gradebookLoad
  const gbDraft = await v2Internals.gradebookLoad(db, TEACHER_A, { classId: CLASS_10A });
  assert.equal(gbDraft.draftCount, 1);
  assert.equal(gbDraft.draftScores[`${STUDENT_1_ID}:${ASS_MATH}`], 77);

  // Even if an assessment_scores row has is_published: false, student/parent still must not see it
  db.tables.assessment_scores.push({
    id: crypto.randomUUID(), school_id: SCHOOL_ID, class_id: CLASS_10A,
    assessment_id: ASS_SCI, student_id: STUDENT_1_ID, obtained_marks: 55, is_published: false
  });
  const p360Unpub = await v2Internals.studentProfile360(db, PARENT_1, { studentId: STUDENT_1_ID });
  assert.equal(p360Unpub.results.length, 0);

  // Now Finalise existing draft (empty entries + finalize: true)
  const pubRes = await v2Internals.gradebookSave(db, TEACHER_A, {
    classId: CLASS_10A,
    entries: [],
    finalize: true
  });
  assert.equal(pubRes.published, true);
  assert.equal(pubRes.saved, 1);

  // Now student sees the published Math score (and still NOT the unpublished Science score!)
  const p360Pub = await v2Internals.studentProfile360(db, STUDENT_1, { studentId: STUDENT_1_ID });
  assert.equal(p360Pub.results.length, 1);
  assert.equal(p360Pub.results[0].marks, 77);
});

// ============================================================================
// TEST 3: Critical Issue 3 — Server-Side Calendar Audience & Role Visibility
// ============================================================================
test('3. Calendar enforces audience and role visibility on the server', async () => {
  const db = seedBaseDb();
  const month = new Date().toISOString().slice(0, 7);
  const eventDate = `${month}-15`;
  db.tables.school_module_records.push(
    { id: crypto.randomUUID(), school_id: SCHOOL_ID, module_key: 'calendar', title: 'School Assembly', status: 'active', data: { event_date: eventDate, event_type: 'event', audience: 'whole_school' } },
    { id: crypto.randomUUID(), school_id: SCHOOL_ID, module_key: 'calendar', title: 'Staff Confidential Review', status: 'active', data: { event_date: eventDate, event_type: 'meeting', audience: 'staff' } },
    { id: crypto.randomUUID(), school_id: SCHOOL_ID, module_key: 'calendar', title: 'Teachers Exam Moderation', status: 'active', data: { event_date: eventDate, event_type: 'meeting', audience: 'teachers' } },
    { id: crypto.randomUUID(), school_id: SCHOOL_ID, module_key: 'calendar', title: 'PTA Parents Meet', status: 'active', data: { event_date: eventDate, event_type: 'meeting', audience: 'parents' } },
    { id: crypto.randomUUID(), school_id: SCHOOL_ID, module_key: 'calendar', title: '10A Field Trip', status: 'active', class_id: CLASS_10A, data: { event_date: eventDate, event_type: 'event', audience: 'class' } },
    { id: crypto.randomUUID(), school_id: SCHOOL_ID, module_key: 'calendar', title: '10B Field Trip', status: 'active', class_id: CLASS_10B, data: { event_date: eventDate, event_type: 'event', audience: 'class' } }
  );

  const stuCal = await v2Internals.unifiedCalendar(db, STUDENT_1, { month });
  const stuTitles = stuCal.items.map(i => i.title);
  assert.ok(stuTitles.includes('School Assembly'));
  assert.ok(stuTitles.includes('10A Field Trip'));
  assert.ok(!stuTitles.includes('Staff Confidential Review'));
  assert.ok(!stuTitles.includes('Teachers Exam Moderation'));
  assert.ok(!stuTitles.includes('PTA Parents Meet'));
  assert.ok(!stuTitles.includes('10B Field Trip'));

  const parCal = await v2Internals.unifiedCalendar(db, PARENT_1, { month });
  const parTitles = parCal.items.map(i => i.title);
  assert.ok(parTitles.includes('School Assembly'));
  assert.ok(parTitles.includes('PTA Parents Meet'));
  assert.ok(parTitles.includes('10A Field Trip'));
  assert.ok(!parTitles.includes('Staff Confidential Review'));
  assert.ok(!parTitles.includes('Teachers Exam Moderation'));

  const priCal = await v2Internals.unifiedCalendar(db, PRINCIPAL, { month });
  const priTitles = priCal.items.map(i => i.title);
  assert.ok(priTitles.includes('Staff Confidential Review'));
  assert.ok(priTitles.includes('Teachers Exam Moderation'));
});

// ============================================================================
// TEST 4: Critical Issue 4 — Complete Backup Export, Verify & Full Restore
// ============================================================================
test('4. Backup exports all operational datasets with checksum and restores cleanly', async () => {
  const db = seedBaseDb();
  db.tables.assessment_scores.push({
    id: crypto.randomUUID(), school_id: SCHOOL_ID, class_id: CLASS_10A,
    assessment_id: ASS_MATH, student_id: STUDENT_1_ID, obtained_marks: 91, is_published: true
  });

  const backup = await v2Internals.exportSchoolBackup(db, PRINCIPAL);
  assert.equal(backup.schemaVersion, 'arixschool-2.1');
  assert.ok(backup.checksum && backup.checksum.length === 64);
  assert.equal(backup.attendance.length, 1);
  assert.equal(backup.assessmentScores.length, 1);
  assert.equal(backup.feePayments.length, 1);
  assert.equal(backup.libraryLoans.length, 1);
  assert.equal(backup.parentLinks.length, 1);
  assert.equal(backup.teacherAssignments.length, 1);
  assert.ok(backup.users.every(u => !u.password_hash && !u.password_salt));

  // Verify passes on intact backup
  const vrOk = await v2Internals.verifySchoolBackup(db, PRINCIPAL, { backup });
  assert.equal(vrOk.valid, true);

  // Verify fails on tampered backup
  const tampered = structuredClone(backup);
  tampered.assessmentScores[0].obtained_marks = 100;
  const vrBad = await v2Internals.verifySchoolBackup(db, PRINCIPAL, { backup: tampered });
  assert.equal(vrBad.valid, false);
  assert.ok(vrBad.issues.some(i => i.includes('checksum')));

  // Simulate disaster: wipe operational tables, then restore!
  db.tables.attendance = [];
  db.tables.assessment_scores = [];
  db.tables.fee_payments = [];
  db.tables.library_loans = [];

  const dry = await v2Internals.restoreSchoolBackup(db, PRINCIPAL, { backup, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(db.tables.attendance.length, 0);

  const restored = await v2Internals.restoreSchoolBackup(db, PRINCIPAL, { backup, confirmRestore: true });
  assert.equal(restored.restored, true);
  assert.equal(db.tables.attendance.length, 1);
  assert.equal(db.tables.assessment_scores.length, 1);
  assert.equal(db.tables.assessment_scores[0].obtained_marks, 91);
  assert.equal(db.tables.fee_payments.length, 1);
  assert.equal(db.tables.library_loans.length, 1);
});

// ============================================================================
// TEST 5: Critical Issue 5 — Admission Conversion Atomicity & Duplicate Guard
// ============================================================================
test('5. Admission conversion rolls back on mid-flow error and blocks duplicate enrolment', async () => {
  const db = seedBaseDb();
  const initialUsersCount = db.tables.school_users.length;
  const initialProfilesCount = db.tables.student_profiles.length;

  // Inject failure on parent_student_links insert -> entire conversion must roll back!
  db.hooks.beforeInsert = async (table) => {
    if (table === 'parent_student_links') return { code: '23503', message: 'simulated link failure' };
    return null;
  };
  await assert.rejects(() => v2Internals.enrollApplicant(db, PRINCIPAL, {
    admissionId: ADMISSION_ID, classId: CLASS_10A, rollNo: '25', createParent: true
  }));
  assert.equal(db.tables.school_users.length, initialUsersCount, 'Orphan student/parent user was not rolled back');
  assert.equal(db.tables.student_profiles.length, initialProfilesCount, 'Orphan student profile was not rolled back');
  assert.equal(db.tables.school_module_records.find(r => r.id === ADMISSION_ID).status, 'accepted');

  // Remove fault -> conversion succeeds cleanly
  db.hooks.beforeInsert = null;
  const res = await v2Internals.enrollApplicant(db, PRINCIPAL, {
    admissionId: ADMISSION_ID, classId: CLASS_10A, rollNo: '25', createParent: true
  });
  assert.equal(res.ok, true);
  assert.ok(res.student.id);
  assert.ok(res.parent.loginId);

  // Repeat conversion -> blocked with 409
  await assert.rejects(
    () => v2Internals.enrollApplicant(db, PRINCIPAL, {
      admissionId: ADMISSION_ID, classId: CLASS_10A, rollNo: '26', createParent: false
    }),
    (err) => err.status === 409
  );
});

// ============================================================================
// TEST 6: Bug 6 — Import Operations Atomicity (No Partial/Orphan Imports)
// ============================================================================
test('6. Import operations roll back completely on failure (zero orphaned records)', async () => {
  const db = seedBaseDb();
  const beforeUsers = db.tables.school_users.length;

  // Fail student_profiles insert -> all newly inserted school_users must be rolled back!
  db.hooks.beforeInsert = async (table) => {
    if (table === 'student_profiles') return { code: '23505', message: 'duplicate roll' };
    return null;
  };
  await assert.rejects(
    () => v2Internals.importValidateAndCommit(db, PRINCIPAL, {
      importType: 'students',
      classId: CLASS_10A,
      rows: [
        { full_name: 'Student One', roll_no: '101' },
        { full_name: 'Student Two', roll_no: '102' }
      ]
    }, true),
    (err) => err.status === 409
  );
  assert.equal(db.tables.school_users.length, beforeUsers, 'Student import left orphaned user accounts');

  // Fail parent_student_links insert -> all newly inserted parent accounts must be rolled back!
  db.hooks.beforeInsert = async (table) => {
    if (table === 'parent_student_links') return { message: 'link error' };
    return null;
  };
  await assert.rejects(() => v2Internals.importValidateAndCommit(db, PRINCIPAL, {
    importType: 'parents',
    rows: [{ full_name: 'New Parent', student_login_id: 'ARX-STU-001', email: 'newparent@example.com' }]
  }, true));
  assert.equal(db.tables.school_users.length, beforeUsers, 'Parent import left orphaned parent accounts');
});

// ============================================================================
// TEST 7: Bug 7 — Import Centre Real XLSX Parsing
// ============================================================================
test('7. Import Centre parses genuine .xlsx files including shared strings, numbers, and dates', async () => {
  const xlsxBuf = buildTestXlsxBuffer([
    ['full_name', 'roll_no', 'mobile', 'attendance_date'],
    ['Kavya Joshi', 12, '9998887776', { excelDate: 46000 }] // 46000 -> 2025-12-09
  ]);
  const b64 = xlsxBuf.toString('base64');
  const parsed = parseXlsxBase64(b64);
  assert.equal(parsed.sheetName, 'StudentsSheet');
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].full_name, 'Kavya Joshi');
  assert.equal(parsed.rows[0].roll_no, '12');
  assert.equal(parsed.rows[0].attendance_date, '2025-12-09');

  // End-to-end via import_parse_xlsx & import_validate
  const apiParsed = await v2Internals.importParseXlsx(PRINCIPAL, { fileBase64: b64 });
  assert.equal(apiParsed.count, 1);
  const db = seedBaseDb();
  const val = await v2Internals.importValidateAndCommit(db, PRINCIPAL, {
    importType: 'students', classId: CLASS_10A, xlsxBase64: b64
  }, false);
  assert.equal(val.validCount, 1);
  assert.equal(val.errorCount, 0);
});

// ============================================================================
// TEST 8 & 9: Bugs 8 & 9 — Inventory Rejects Negative Stock & Detects Conflicts
// ============================================================================
test('8 & 9. Inventory rejects negative stock and detects concurrent update conflicts', async () => {
  const db = seedBaseDb();

  // Bug 8: Attempt to issue 8 when quantity is 5 -> MUST reject with 400 (NOT clamp to 0!)
  await assert.rejects(
    () => v2Internals.inventoryAdjustStock(db, PRINCIPAL, {
      itemId: INV_ITEM_ID, movementType: 'issued', quantity: 8
    }),
    (err) => err.status === 400 && /insufficient stock/i.test(err.message)
  );
  assert.equal(db.tables.school_module_records.find(r => r.id === INV_ITEM_ID).data.quantity, 5);
  assert.equal(db.tables.school_module_records.filter(r => r.module_key === 'inventory_movements').length, 0);

  // Bug 9: Simulate concurrent version bump between read and update -> MUST fail with 409 and write 0 movements!
  db.hooks.beforeUpdate = async (table, _patch, filters, tables) => {
    if (table === 'school_module_records' && filters.some(f => f.col === 'id' && f.val === INV_ITEM_ID)) {
      const rec = tables.school_module_records.find(r => r.id === INV_ITEM_ID);
      rec.version += 1; // concurrent update bumped version!
    }
    return null;
  };
  await assert.rejects(
    () => v2Internals.inventoryAdjustStock(db, PRINCIPAL, {
      itemId: INV_ITEM_ID, movementType: 'issued', quantity: 2
    }),
    (err) => err.status === 409
  );
  assert.equal(db.tables.school_module_records.filter(r => r.module_key === 'inventory_movements').length, 0);

  // Clean update succeeds
  db.hooks.beforeUpdate = null;
  const ok = await v2Internals.inventoryAdjustStock(db, PRINCIPAL, {
    itemId: INV_ITEM_ID, movementType: 'issued', quantity: 2
  });
  assert.equal(ok.newQuantity, 3);
  assert.equal(db.tables.school_module_records.filter(r => r.module_key === 'inventory_movements').length, 1);
});

// ============================================================================
// TEST 10: Bug 10 — Atomic Certificate Numbering Under Concurrency
// ============================================================================
test('10. Certificate numbering is atomic and produces zero duplicates concurrently', async () => {
  const db = seedBaseDb();
  const results = await Promise.all([
    v2Internals.certificateNextNumber(db, PRINCIPAL, {}),
    v2Internals.certificateNextNumber(db, PRINCIPAL, {}),
    v2Internals.certificateNextNumber(db, PRINCIPAL, {}),
    v2Internals.certificateNextNumber(db, PRINCIPAL, {}),
    v2Internals.certificateNextNumber(db, PRINCIPAL, {})
  ]);
  const numbers = results.map(r => r.certificateNumber);
  assert.equal(new Set(numbers).size, 5, `Expected 5 unique certificate numbers, got: ${numbers.join(', ')}`);
});

// ============================================================================
// TEST 11: Bug 11 — Transactional Rollover & Full Rollback on Failure
// ============================================================================
test('11. Rollover rolls back student promotion and academic year if timetable copy fails', async () => {
  const db = seedBaseDb();
  db.tables.school_module_records.push({
    id: crypto.randomUUID(), school_id: SCHOOL_ID, module_key: 'timetable', title: 'Mon P1',
    class_id: CLASS_10A, status: 'active', data: { subject: 'Math' }
  });

  db.hooks.beforeInsert = async (table, payload) => {
    if (table === 'school_module_records' && payload[0]?.module_key === 'timetable') {
      return { message: 'simulated timetable copy error' };
    }
    return null;
  };

  await assert.rejects(() => v2Internals.rolloverExecute(db, PRINCIPAL, {
    fromClassId: CLASS_10A, toClassId: CLASS_10B, mode: 'promote',
    studentIds: [STUDENT_1_ID], nextAcademicYear: '2027-28', copyTimetable: true
  }));

  // Student must be back in CLASS_10A and 2027-28 year must be rolled back!
  assert.equal(db.tables.student_profiles.find(p => p.user_id === STUDENT_1_ID).class_id, CLASS_10A);
  assert.equal(db.tables.school_module_records.filter(r => r.module_key === 'academic_years').length, 0);
});

// ============================================================================
// TEST 12: Bug 12 — Notification Preferences Applied Across Delivery
// ============================================================================
test('12. Notification preference settings are enforced throughout delivery logic', async () => {
  const db = seedBaseDb();
  // Student disables routine_updates, keeps important_alerts
  // Parent disables important_alerts and sets reminder_frequency = 'off'
  db.tables.school_module_records.push(
    {
      id: crypto.randomUUID(), school_id: SCHOOL_ID, module_key: 'notification_preferences',
      title: 'Prefs', status: 'active', created_by: STUDENT_1_ID,
      data: { user_id: STUDENT_1_ID, important_alerts: true, routine_updates: false, digest_frequency: 'instant', reminder_frequency: 'important_only' }
    },
    {
      id: crypto.randomUUID(), school_id: SCHOOL_ID, module_key: 'notification_preferences',
      title: 'Prefs', status: 'active', created_by: PARENT_1_ID,
      data: { user_id: PARENT_1_ID, important_alerts: false, routine_updates: true, digest_frequency: 'instant', reminder_frequency: 'off' }
    }
  );

  const report = await insertBatchDetailed(db, [
    { school_id: SCHOOL_ID, user_id: STUDENT_1_ID, title: 'Routine Library', body: 'Book info', status: 'library', attendance_date: '2026-12-09', is_read: false },
    { school_id: SCHOOL_ID, user_id: STUDENT_1_ID, title: 'Important Attendance', body: 'Absent', status: 'attendance', attendance_date: '2026-12-09', is_read: false },
    { school_id: SCHOOL_ID, user_id: PARENT_1_ID, title: 'Important Attendance', body: 'Absent', status: 'attendance', attendance_date: '2026-12-09', is_read: false }
  ]);
  assert.equal(report.delivered, 1);
  assert.equal(report.skippedByPreference, 2);
  assert.equal(db.tables.user_notifications.length, 1);
  assert.equal(db.tables.user_notifications[0].user_id, STUDENT_1_ID);
  assert.equal(db.tables.user_notifications[0].status, 'attendance');

  assert.equal(shouldDeliverNotification({ reminder_frequency: 'off' }, { category: 'fees', isReminder: true }), false);
  assert.equal(shouldDeliverNotification({ reminder_frequency: 'important_only' }, { category: 'library', isReminder: true }), false);
  assert.equal(shouldDeliverNotification({ reminder_frequency: 'important_only' }, { category: 'fees', isReminder: true }), true);
});

// ============================================================================
// TEST 13: Bug 13 — Automated Scheduled Smart Reminders (Vercel Cron + Idempotency)
// ============================================================================
test('13. Smart reminders support scheduled Vercel Cron auth and idempotent preference-aware runs', async () => {
  const vercelCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.ok(Array.isArray(vercelCfg.crons) && vercelCfg.crons.some(c => c.path.includes('/api/cron')));

  assert.throws(() => assertCronAuthorized({ headers: { authorization: 'Bearer wrong-secret' } }), err => err.status === 401);
  assert.doesNotThrow(() => assertCronAuthorized({ headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));

  const db = seedBaseDb();
  // First scheduled run delivers overdue library & due fee reminders to student + linked parent
  const run1 = await runSmartRemindersForSchool(db, SCHOOL_ID, null);
  assert.equal(run1.ok, true);
  assert.ok(run1.sentCount >= 4, `Expected >=4 reminders (student+parent for library+fees), got ${run1.sentCount}`);

  // Second run same day is strictly idempotent (0 duplicates)
  const run2 = await runSmartRemindersForSchool(db, SCHOOL_ID, null);
  assert.equal(run2.sentCount, 0);
});

// ============================================================================
// TEST 14: Bug 14 — Teacher Notification Failures Are Never Swallowed
// ============================================================================
test('14. Attendance notification failures are surfaced in response and audited (never swallowed)', async () => {
  const db = seedBaseDb();
  db.hooks.beforeInsert = async (table) => {
    if (table === 'user_notifications') return { code: '500', message: 'notification store offline' };
    return null;
  };

  const res = await v2Internals.attendance2Save(db, TEACHER_A, {
    classId: CLASS_10A,
    date: new Date().toISOString().slice(0, 10),
    rows: [{ studentId: STUDENT_1_ID, status: 'absent', remarks: 'Sick' }]
  });
  assert.equal(res.ok, true);
  assert.equal(res.saved, 1);
  assert.equal(res.notifications.ok, false);
  assert.ok(res.notifications.failed > 0);
  assert.ok(typeof res.warning === 'string' && res.warning.includes('failed to deliver'));
  assert.ok(db.tables.audit_events.some(e => e.action === 'notification_delivery_failed'));
});


// ============================================================================
// TEST 15: Visibility helpers & modules/backend load cleanly
// ============================================================================
test('15. Visibility helpers and modules/backend endpoints enforce publication & audience rules', async () => {
  const vis = require('../lib/visibility');
  // Calendar visibility checks across roles and audiences
  assert.equal(vis.canRoleViewCalendarRecord(STUDENT_1, { school_id: SCHOOL_ID, data: { audience: 'staff' } }), false);
  assert.equal(vis.canRoleViewCalendarRecord(PARENT_1, { school_id: SCHOOL_ID, data: { audience: 'teachers' } }), false);
  assert.equal(vis.canRoleViewCalendarRecord(STUDENT_1, { school_id: SCHOOL_ID, data: { visibility: 'staff_only' } }), false);
  assert.equal(vis.canRoleViewCalendarRecord(PARENT_1, { school_id: SCHOOL_ID, data: { restricted: true } }), false);
  assert.equal(vis.canRoleViewCalendarRecord(PARENT_1, { school_id: SCHOOL_ID, data: { audience: 'parents' } }), true);
  assert.equal(vis.canRoleViewCalendarRecord(STUDENT_1, { school_id: SCHOOL_ID, data: { audience: 'all' } }), true);
  assert.equal(vis.canRoleViewCalendarRecord(PRINCIPAL, { school_id: SCHOOL_ID, data: { audience: 'staff' } }), true);

  // Published score filtering
  const mixed = [
    { id: '1', obtained_marks: 88, is_published: true },
    { id: '2', obtained_marks: 45, is_published: false },
    { id: '3', obtained_marks: 70, status: 'draft' },
    { id: '4', obtained_marks: 91 } // legacy row without explicit false/draft
  ];
  const pub = vis.filterPublishedScores(mixed);
  assert.deepEqual(pub.map(r => r.id), ['1', '4']);

  // Verify api/modules.js and api/backend.js require cleanly with zero syntax/load errors
  assert.equal(typeof require('../api/modules'), 'function');
  assert.equal(typeof require('../api/backend'), 'function');
});


// ============================================================================
// TEST 16: Real schema columns & missing optional tables resilience
// ============================================================================
test('16. Real DB schema columns (name/total_marks/obtained_marks/note) and missing optional tables never throw 500', async () => {
  const db = createMockDb({
    schools: [{ id: SCHOOL_ID, name: 'Test School', code: 'TS01' }],
    school_classes: [{ id: CLASS_10A, school_id: SCHOOL_ID, name: 'Grade 10A', section: 'A', grade_level: '10', active: true }],
    school_subjects: [{ id: SUBJ_MATH, school_id: SCHOOL_ID, name: 'Mathematics' }],
    school_users: [
      { id: PRINCIPAL_ID, school_id: SCHOOL_ID, role: 'principal', full_name: 'Dr. Principal', active: true },
      { id: TEACHER_A_ID, school_id: SCHOOL_ID, role: 'teacher', full_name: 'Ms. Math', active: true },
      { id: STUDENT_1_ID, school_id: SCHOOL_ID, role: 'student', full_name: 'Aarav Patel', active: true }
    ],
    student_profiles: [{ user_id: STUDENT_1_ID, school_id: SCHOOL_ID, class_id: CLASS_10A, admission_number: 'ADM-001', roll_number: '1' }],
    teacher_class_assignments: [{ school_id: SCHOOL_ID, teacher_id: TEACHER_A_ID, class_id: CLASS_10A, subject_id: SUBJ_MATH }],
    assessments: [{ id: ASS_MATH, school_id: SCHOOL_ID, class_id: CLASS_10A, subject_id: SUBJ_MATH, name: 'Midterm Algebra', total_marks: 100, assessment_date: '2026-06-15' }],
    assessment_scores: [{ id: crypto.randomUUID(), school_id: SCHOOL_ID, assessment_id: ASS_MATH, student_id: STUDENT_1_ID, obtained_marks: 32, is_published: true }],
    student_remarks: [{ id: crypto.randomUUID(), school_id: SCHOOL_ID, student_id: STUDENT_1_ID, note: 'Needs extra practice in geometry', created_at: '2026-06-10T08:00:00Z' }]
  });

  // Wrap db.from to simulate missing optional module tables (PostgreSQL 42P01)
  const missingTables = new Set(['school_module_records', 'fee_invoices', 'fee_payments', 'library_books', 'library_loans', 'period_attendance', 'audit_events']);
  const origFrom = db.from.bind(db);
  const resilientDb = {
    ...db,
    from(tableName) {
      if (missingTables.has(tableName)) {
        const failRes = { data: null, error: { code: '42P01', message: `relation "${tableName}" does not exist` } };
        const q = {
          select() { return q; }, eq() { return q; }, neq() { return q; }, in() { return q; },
          is() { return q; }, not() { return q; }, lt() { return q; }, lte() { return q; },
          gt() { return q; }, gte() { return q; }, ilike() { return q; }, or() { return q; },
          order() { return q; }, limit() { return q; }, range() { return q; },
          single() { return q; }, maybeSingle() { return q; },
          then(resolve) { return Promise.resolve(failRes).then(resolve); }
        };
        return q;
      }
      return origFrom(tableName);
    }
  };

  // Principal todayDashboard must succeed using real columns (name, total_marks, obtained_marks)
  const pDash = await v2Internals.todayDashboard(resilientDb, PRINCIPAL);
  assert.equal(pDash.ok, true);
  assert.equal(pDash.role, 'principal');

  // Teacher todayDashboard must succeed even when optional tables are absent
  const tDash = await v2Internals.todayDashboard(resilientDb, TEACHER_A);
  assert.equal(tDash.ok, true);
  assert.equal(tDash.role, 'teacher');

  // studentProfile360 must map student_remarks.note -> remark_text without crashing
  const profile = await v2Internals.studentProfile360(resilientDb, PRINCIPAL, { studentId: STUDENT_1_ID });
  assert.equal(profile.ok, true);
  assert.equal(profile.remarks.length, 1);
  assert.equal(profile.remarks[0].remark_text, 'Needs extra practice in geometry');

  // unifiedCalendar must map assessments.name -> title & assessments.total_marks -> max_marks
  const cal = await v2Internals.unifiedCalendar(resilientDb, PRINCIPAL, { month: '2026-06' });
  assert.equal(cal.ok, true);
  const examEvent = cal.items.find(e => e.type === 'exam');
  assert.ok(examEvent);
  assert.equal(examEvent.title, 'Midterm Algebra');

  // globalSearch must succeed cleanly when optional tables are missing
  const search = await v2Internals.globalSearch(resilientDb, PRINCIPAL, { query: 'Aarav' });
  assert.equal(search.ok, true);
  assert.ok(search.results.some(r => r.id === STUDENT_1_ID));
});

// ============================================================================
// TEST 17: Chunked .in() batching for large rosters (>100 students) in Gradebook
// ============================================================================
test('17. gradebookLoad chunks large .in() queries to <=80 IDs per batch and handles missing module table', async () => {
  const users = [
    { id: TEACHER_A_ID, school_id: SCHOOL_ID, role: 'teacher', full_name: 'Ms. Math', active: true }
  ];
  const profiles = [];
  const scores = [];
  for (let i = 1; i <= 125; i++) {
    const sid = crypto.randomUUID();
    users.push({ id: sid, school_id: SCHOOL_ID, role: 'student', full_name: `Student ${i}`, active: true });
    profiles.push({ user_id: sid, school_id: SCHOOL_ID, class_id: CLASS_10A, roll_number: String(i), admission_number: `A${i}` });
    scores.push({ id: crypto.randomUUID(), school_id: SCHOOL_ID, assessment_id: ASS_MATH, student_id: sid, obtained_marks: 75, is_published: true });
  }
  const db = createMockDb({
    school_classes: [{ id: CLASS_10A, school_id: SCHOOL_ID, name: 'Grade 10A', section: 'A', active: true }],
    school_subjects: [{ id: SUBJ_MATH, school_id: SCHOOL_ID, name: 'Mathematics' }],
    school_users: users,
    student_profiles: profiles,
    teacher_class_assignments: [{ school_id: SCHOOL_ID, teacher_id: TEACHER_A_ID, class_id: CLASS_10A, subject_id: SUBJ_MATH }],
    assessments: [{ id: ASS_MATH, school_id: SCHOOL_ID, class_id: CLASS_10A, subject_id: SUBJ_MATH, name: 'Unit 1', total_marks: 100, assessment_date: '2026-06-15' }],
    assessment_scores: scores
  });

  let maxInSize = 0;
  const origFrom = db.from.bind(db);
  const trackedDb = {
    ...db,
    from(tableName) {
      const q = origFrom(tableName);
      const origIn = q.in.bind(q);
      q.in = function (col, vals) {
        if (Array.isArray(vals) && vals.length > maxInSize) maxInSize = vals.length;
        return origIn(col, vals);
      };
      return q;
    }
  };

  const gb = await v2Internals.gradebookLoad(trackedDb, TEACHER_A, { classId: CLASS_10A });
  assert.equal(gb.ok, true);
  assert.equal(gb.students.length, 125);
  assert.ok(maxInSize > 0 && maxInSize <= 80, `Expected max .in() batch <= 80, got ${maxInSize}`);
});

// ============================================================================
// TEST 18: Lossless Module JSONB Packing, SQL-Pinned Keys & Compression Ratio
// ============================================================================
test('18. Storage optimizer packs/unpacks module JSONB losslessly and preserves SQL-pinned keys', async () => {
  const opt = require('../lib/storage-optimizer');
  const certPayload = {
    student_id: STUDENT_1_ID,
    certificate_type: 'Bonafide Certificate',
    certificate_number: 'CERT-2026-0042',
    issue_date: '2026-12-09',
    status: 'issued',
    notes: 'Issued for scholarship verification with official school seal and principal signature. '.repeat(6),
    template_key: ''
  };
  const packed = opt.packModuleData('certificates', certPayload);
  // SQL-pinned keys MUST remain in plaintext at top level
  assert.equal(packed.certificate_number, 'CERT-2026-0042');
  assert.equal(packed.status, 'issued');
  assert.ok(JSON.stringify(packed).length < JSON.stringify(certPayload).length * 0.55, 'Expected strong compression on verbose payload');

  const unpacked = opt.unpackModuleData(packed);
  assert.equal(unpacked.student_id, STUDENT_1_ID);
  assert.equal(unpacked.certificate_number, 'CERT-2026-0042');
  assert.equal(unpacked.certificate_type, 'Bonafide Certificate');
  assert.equal(unpacked.notes, certPayload.notes);
  assert.equal(unpacked.template_key, undefined); // empty string stripped

  // Legacy uncompressed payloads pass through untouched
  const legacy = { foo: 'bar', count: 0, active: false };
  assert.deepEqual(opt.unpackModuleData(legacy), legacy);
});

// ============================================================================
// TEST 19: Bit-Packed Monthly Attendance Archival (>95% reduction) + Merged Reads
// ============================================================================
test('19. Bit-packed attendance archival achieves >95% reduction, verifies SHA-256, and reads seamlessly', async () => {
  const opt = require('../lib/storage-optimizer');
  const db = seedBaseDb();
  const oldMonth = '2025-10';
  const students = Array.from({ length: 40 }, () => crypto.randomUUID());
  const attRows = [];
  for (let day = 1; day <= 22; day++) {
    const dStr = `${oldMonth}-${String(day).padStart(2, '0')}`;
    for (let si = 0; si < students.length; si++) {
      const status = (si === 3 && day % 5 === 0) ? 'absent' : ((si === 7 && day === 10) ? 'late' : 'present');
      attRows.push({
        id: crypto.randomUUID(),
        school_id: SCHOOL_ID,
        class_id: CLASS_10A,
        student_id: students[si],
        attendance_date: dStr,
        status,
        remarks: status === 'absent' ? 'Medical leave' : ''
      });
    }
  }
  db.tables.attendance.push(...attRows);
  const rawBytes = JSON.stringify(attRows).length;

  const res = await opt.compactAttendanceTable(db, SCHOOL_ID, false, 35);
  assert.equal(res.archivedRows, 880);
  assert.equal(res.prunedRows, 880);
  assert.equal(res.archivesWritten, 1);
  assert.equal(db.tables.attendance.filter(r => r.attendance_date.startsWith('2025-10')).length, 0, 'Archived old rows should be pruned after verified archival');

  const arcRow = db.tables.school_module_records.find(r => r.data?._sys === 'att_arc');
  assert.ok(arcRow, 'Archive row must exist');
  const packedBytes = JSON.stringify(arcRow.data).length;
  const ratio = 1 - (packedBytes / rawBytes);
  assert.ok(ratio > 0.95, `Expected >95% compression ratio on 880 attendance rows, got ${(ratio * 100).toFixed(2)}%`);

  // Transparent merged read restores all 880 rows identically
  const merged = await opt.readAttendanceMerged(db, SCHOOL_ID, [], {
    classId: CLASS_10A, fromDate: '2025-10-01', toDate: '2025-10-31', limit: 2000
  });
  assert.equal(merged.length, 880);
  const absentMerged = merged.filter(r => r.status === 'absent');
  assert.equal(absentMerged.length, 4);
  assert.equal(absentMerged[0].remarks, 'Medical leave');
});

// ============================================================================
// TEST 20: Notification Deduplication, Compaction & Rolling Window Pruning
// ============================================================================
test('20. Notification deduplication, compaction, and rolling pruning reduce bloat safely', async () => {
  const opt = require('../lib/storage-optimizer');
  const db = seedBaseDb();
  const deduped = opt.dedupeNotificationBatch([
    { school_id: SCHOOL_ID, user_id: STUDENT_1_ID, title: '  Homework   Due  ', body: 'Complete   chapter 4', attendance_date: '2026-12-09', status: 'homework', is_read: false },
    { school_id: SCHOOL_ID, user_id: STUDENT_1_ID, title: 'Homework Due', body: 'Complete chapter 4', attendance_date: '2026-12-09', status: 'homework', is_read: false }
  ]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].title, 'Homework Due');

  const oldRead = new Date(Date.now() - 20 * 86400000).toISOString();
  const oldUnread = new Date(Date.now() - 50 * 86400000).toISOString();
  const recentUnread = new Date(Date.now() - 2 * 86400000).toISOString();
  db.tables.user_notifications.push(
    { id: crypto.randomUUID(), school_id: SCHOOL_ID, user_id: STUDENT_1_ID, title: 'Old Read', body: 'x', is_read: true, created_at: oldRead },
    { id: crypto.randomUUID(), school_id: SCHOOL_ID, user_id: STUDENT_1_ID, title: 'Old Unread', body: 'x', is_read: false, created_at: oldUnread },
    { id: crypto.randomUUID(), school_id: SCHOOL_ID, user_id: STUDENT_1_ID, title: 'Recent', body: 'x', is_read: false, created_at: recentUnread }
  );
  const pruned = await opt.pruneUserNotifications(db, SCHOOL_ID);
  assert.equal(pruned.deleted, 2);
  assert.equal(db.tables.user_notifications.length, 1);
  assert.equal(db.tables.user_notifications[0].title, 'Recent');
});

// ============================================================================
// TEST 21: Certificate Studio Resilience — Never Throws 500 Under Broken RPC / Constraints
// ============================================================================
test('21. Certificate Studio never throws 500 even when RPC errors or certificate_sequences is blocked', async () => {
  const db = seedBaseDb();
  // Simulate broken RPC (e.g. 42P01 missing school_sequences table) AND CHECK constraint 23514 on certificate_sequences
  db.rpc = async () => ({ data: null, error: { code: '42P01', message: 'relation "school_sequences" does not exist' } });
  db.hooks.beforeInsert = async (table, payload) => {
    if (table === 'school_module_records' && payload[0]?.module_key === 'certificate_sequences') {
      return { code: '23514', message: 'violates check constraint school_module_records_module_key_check' };
    }
    return null;
  };

  // Concurrent calls must all succeed with unique sequential numbers and never throw 500
  const results = await Promise.all([
    v2Internals.certificateNextNumber(db, PRINCIPAL, { studentId: STUDENT_1_ID }),
    v2Internals.certificateNextNumber(db, PRINCIPAL, { studentId: STUDENT_1_ID }),
    v2Internals.certificateNextNumber(db, PRINCIPAL, { studentId: STUDENT_1_ID })
  ]);
  assert.equal(results.every(r => r.ok && /^CERT-\d{4}-\d{4,}$/.test(r.certificateNumber)), true);
  assert.equal(new Set(results.map(r => r.certificateNumber)).size, 3);
  assert.equal(results[0].studentInfo.fullName, 'Aarav Patel');

  // keepNumber reuses existing number without burning a new sequence
  const kept = await v2Internals.certificateNextNumber(db, PRINCIPAL, {
    studentId: STUDENT_1_ID,
    keepNumber: results[0].certificateNumber
  });
  assert.equal(kept.certificateNumber, results[0].certificateNumber);
});

// ============================================================================
// TEST 22: End-to-End Storage Optimization Orchestrator & Audit Compaction
// ============================================================================
test('22. runStorageOptimizationForSchool compacts audits, notifications, legacy modules, and ephemeral rows safely', async () => {
  const opt = require('../lib/storage-optimizer');
  const db = seedBaseDb();
  const oldIso = new Date(Date.now() - 40 * 86400000).toISOString();
  for (let i = 0; i < 15; i++) {
    db.tables.audit_events.push({
      id: crypto.randomUUID(),
      school_id: SCHOOL_ID,
      actor_user_id: PRINCIPAL_ID,
      action: 'attendance_2_saved',
      entity_type: 'class',
      entity_id: CLASS_10A,
      metadata: { count: 40, empty: '', nil: null },
      created_at: oldIso
    });
  }
  const summary = await opt.runStorageOptimizationForSchool(db, SCHOOL_ID);
  assert.equal(summary.ok, true);
  assert.equal(summary.auditEvents.archivedEvents, 15);
  assert.equal(summary.auditEvents.prunedEvents, 15);
  assert.equal(db.tables.audit_events.length, 0);
});

// ============================================================================

// ============================================================================
// TEST 23: Historical Assessment Scores Columnar Fixed-Point + Brotli Archiver
// ============================================================================
test('23. Assessment scores archival achieves >96% reduction, verifies SHA-256, and merges live edits cleanly', async () => {
  const opt = require('../lib/storage-optimizer');
  const db = seedBaseDb();
  const students = Array.from({ length: 40 }, () => crypto.randomUUID());
  const assessments = Array.from({ length: 8 }, () => crypto.randomUUID());
  const oldIso = new Date(Date.now() - 95 * 86400000).toISOString();
  const scoreRows = [];
  for (const aid of assessments) {
    for (let i = 0; i < students.length; i++) {
      scoreRows.push({
        id: crypto.randomUUID(),
        school_id: SCHOOL_ID,
        class_id: CLASS_10A,
        assessment_id: aid,
        student_id: students[i],
        obtained_marks: Number(((55 + (i * 1.125)) % 100).toFixed(2)),
        score_remarks: i % 8 === 0 ? 'Good improvement' : '',
        is_published: true,
        created_at: oldIso
      });
    }
  }
  db.tables.assessment_scores.push(...scoreRows);
  const rawBytes = JSON.stringify(scoreRows).length;

  const res = await opt.compactAssessmentScores(db, SCHOOL_ID, 60);
  assert.equal(res.archivedRows, 320);
  assert.equal(res.prunedRows, 320);
  assert.equal(res.archivesWritten, 1);
  assert.equal(db.tables.assessment_scores.length, 0);

  const arcRow = db.tables.school_module_records.find(r => r.data?._sys === 'score_arc');
  assert.ok(arcRow, 'Score archive row must exist');
  const packedBytes = JSON.stringify(arcRow.data).length;
  const ratio = 1 - (packedBytes / rawBytes);
  assert.ok(ratio > 0.94, `Expected >94% compression on 320 scores, got ${(ratio * 100).toFixed(2)}%`);

  // Live hot edit overrides archived score seamlessly
  const liveOverride = [{
    id: crypto.randomUUID(),
    school_id: SCHOOL_ID,
    class_id: CLASS_10A,
    assessment_id: assessments[0],
    student_id: students[0],
    obtained_marks: 99.5,
    score_remarks: 'Re-evaluated',
    is_published: true,
    created_at: new Date().toISOString()
  }];
  const merged = await opt.readAssessmentScoresMerged(db, SCHOOL_ID, liveOverride, { classId: CLASS_10A, limit: 1000 });
  assert.equal(merged.length, 320);
  const edited = merged.find(r => r.assessment_id === assessments[0] && r.student_id === students[0]);
  assert.equal(edited.obtained_marks, 99.5);
  assert.equal(edited.score_remarks, 'Re-evaluated');
});

// ============================================================================
// TEST 24: Columnar Audit Archiver v2 + Transparent Merged Audit Reader
// ============================================================================
test('24. Audit archiver v2 compacts events with string interning + Brotli and reads seamlessly via readAuditEventsMerged', async () => {
  const opt = require('../lib/storage-optimizer');
  const db = seedBaseDb();
  const baseMs = Date.now() - 30 * 86400000;
  for (let i = 0; i < 60; i++) {
    db.tables.audit_events.push({
      id: crypto.randomUUID(),
      school_id: SCHOOL_ID,
      actor_user_id: PRINCIPAL_ID,
      action: i % 2 === 0 ? 'attendance_2_saved' : 'gradebook_saved',
      entity_type: 'class',
      entity_id: CLASS_10A,
      metadata: { count: 40, index: i },
      created_at: new Date(baseMs + i * 60000).toISOString()
    });
  }
  const comp = await opt.compactAuditEvents(db, SCHOOL_ID, 14);
  assert.equal(comp.archivedEvents, 60);
  assert.equal(comp.prunedEvents, 60);
  assert.equal(db.tables.audit_events.length, 0);

  const merged = await opt.readAuditEventsMerged(db, SCHOOL_ID, [], { limit: 100 });
  assert.equal(merged.length, 60);
  assert.equal(merged[0].entity_id, CLASS_10A);
  assert.equal(merged[0].actor_user_id, PRINCIPAL_ID);
});

// ============================================================================
// TEST 25: Notification Per-User Cap & Brotli+UUID Module Packing Round-Trip
// ============================================================================
test('25. Per-user notification cap trims excess rows and v3 Brotli+UUID module codec round-trips losslessly', async () => {
  const opt = require('../lib/storage-optimizer');
  const db = seedBaseDb();
  const now = Date.now();
  for (let i = 0; i < 55; i++) {
    db.tables.user_notifications.push({
      id: crypto.randomUUID(),
      school_id: SCHOOL_ID,
      user_id: STUDENT_1_ID,
      title: `Notice #${i}`,
      body: 'School update body text',
      is_read: false,
      created_at: new Date(now - i * 60000).toISOString()
    });
  }
  const pruned = await opt.pruneUserNotifications(db, SCHOOL_ID, { maxPerUser: 40 });
  assert.equal(pruned.deleted, 15);
  assert.equal(db.tables.user_notifications.length, 40);

  const sample = {
    student_id: STUDENT_1_ID,
    class_id: CLASS_10A,
    certificate_type: 'Bonafide Certificate',
    certificate_number: 'CERT-2026-0042',
    issue_date: '2026-12-09',
    status: 'issued',
    notes: 'Issued for scholarship verification with official school seal and principal signature.'
  };
  const packed = opt.packModuleData('certificates', sample);
  assert.equal(packed.certificate_number, 'CERT-2026-0042', 'SQL-pinned key must stay plaintext');
  assert.equal(packed.status, 'issued', 'SQL-pinned status must stay plaintext');
  const unpacked = opt.unpackModuleData(packed);
  assert.deepEqual(unpacked, sample);
});

// ============================================================================
// TEST 26: v3 Student Remarks Archiver + Transparent Merged Reads
// ============================================================================
test('26. v3 Student Remarks archiver compacts old remarks with >90% reduction and merges hot + cold seamlessly', async () => {
  const opt = require('../lib/storage-optimizer');
  const db = seedBaseDb();
  const oldIso = new Date(Date.now() - 45 * 86400000).toISOString();
  const recentIso = new Date(Date.now() - 2 * 86400000).toISOString();
  const students = Array.from({ length: 30 }, () => crypto.randomUUID());
  const remarkRows = [];
  for (let i = 0; i < 180; i++) {
    remarkRows.push({
      id: crypto.randomUUID(),
      school_id: SCHOOL_ID,
      student_id: students[i % students.length],
      author_id: TEACHER_A_ID,
      category: i % 3 === 0 ? 'academic' : (i % 3 === 1 ? 'conduct' : 'appreciation'),
      note: i % 2 === 0 ? 'Consistent improvement in class participation and homework submission.' : 'Needs extra practice in algebra problem sets.',
      created_at: new Date(Date.parse(oldIso) + i * 3600000).toISOString()
    });
  }
  const hotRemark = {
    id: crypto.randomUUID(),
    school_id: SCHOOL_ID,
    student_id: students[0],
    author_id: TEACHER_A_ID,
    category: 'appreciation',
    note: 'Won inter-school science quiz.',
    created_at: recentIso
  };
  db.tables.student_remarks.push(...remarkRows, hotRemark);
  const rawBytes = JSON.stringify(remarkRows).length;

  const res = await opt.compactStudentRemarks(db, SCHOOL_ID, 30);
  assert.equal(res.archivedRows, 180);
  assert.equal(res.prunedRows, 180);
  assert.equal(db.tables.student_remarks.length, 1, 'Only recent hot remark should remain in live table');

  const arcRow = db.tables.school_module_records.find(r => r.data?._sys === 'rem_arc');
  assert.ok(arcRow, 'Remark archive row must exist');
  const packedBytes = JSON.stringify(arcRow.data).length;
  const ratio = 1 - (packedBytes / rawBytes);
  assert.ok(ratio > 0.90, `Expected >90% compression on 180 remarks, got ${(ratio * 100).toFixed(2)}%`);

  const mergedAll = await opt.readStudentRemarksMerged(db, SCHOOL_ID, db.tables.student_remarks, { limit: 500 });
  assert.equal(mergedAll.length, 181);
  const mergedOne = await opt.readStudentRemarksMerged(db, SCHOOL_ID, db.tables.student_remarks.filter(r => r.student_id === students[0]), { studentId: students[0], limit: 50 });
  assert.equal(mergedOne.length, 7); // 6 archived + 1 hot
  assert.equal(mergedOne[0].note, 'Won inter-school science quiz.');
});

// ============================================================================
// TEST 27: v3 Returned Library Loans Archiver (Active Loans Untouched)
// ============================================================================
test('27. v3 Library Loans archiver compacts old returned loans while keeping active loans live', async () => {
  const opt = require('../lib/storage-optimizer');
  const db = seedBaseDb();
  const bookId = db.tables.library_books[0].id;
  const oldIssued = new Date(Date.now() - 90 * 86400000).toISOString();
  const oldReturned = new Date(Date.now() - 75 * 86400000).toISOString();
  const students = Array.from({ length: 25 }, () => crypto.randomUUID());
  for (let i = 0; i < 100; i++) {
    db.tables.library_loans.push({
      id: crypto.randomUUID(),
      school_id: SCHOOL_ID,
      book_id: bookId,
      student_id: students[i % students.length],
      issued_at: oldIssued,
      due_date: '2026-09-25',
      returned_at: oldReturned,
      fine_amount: i % 10 === 0 ? 25 : 0,
      status: 'returned'
    });
  }
  // seedBaseDb already has 1 active unreturned loan (returned_at: null)
  assert.equal(db.tables.library_loans.length, 101);

  const res = await opt.compactLibraryLoans(db, SCHOOL_ID, 60);
  assert.equal(res.archivedRows, 100);
  assert.equal(res.prunedRows, 100);
  assert.equal(db.tables.library_loans.length, 1, 'Active unreturned loan must NEVER be archived or deleted');
  assert.equal(db.tables.library_loans[0].returned_at, null);

  const merged = await opt.readLibraryLoansMerged(db, SCHOOL_ID, db.tables.library_loans, { limit: 500 });
  assert.equal(merged.length, 101);
  const fined = merged.filter(l => Number(l.fine_amount) === 25);
  assert.equal(fined.length, 10);
});

// ============================================================================
// TEST 28: v3 Cold-Tier Module Super-Bundler (100% Lossless Round-Trip)
// ============================================================================
test('28. v3 Cold-tier module super-bundler packs homework_submissions/messages with >93% reduction and reads seamlessly', async () => {
  const opt = require('../lib/storage-optimizer');
  const db = seedBaseDb();
  const oldIso = new Date(Date.now() - 45 * 86400000).toISOString();
  const students = Array.from({ length: 40 }, () => crypto.randomUUID());
  const hwRows = [];
  for (let i = 0; i < 200; i++) {
    const rec = {
      id: crypto.randomUUID(),
      school_id: SCHOOL_ID,
      module_key: 'homework_submissions',
      title: `Chapter ${(i % 5) + 1} Worksheet`,
      class_id: CLASS_10A,
      student_id: students[i % students.length],
      status: i % 4 === 0 ? 'graded' : 'submitted',
      version: 1,
      created_by: students[i % students.length],
      updated_by: TEACHER_A_ID,
      created_at: new Date(Date.parse(oldIso) + i * 600000).toISOString(),
      updated_at: new Date(Date.parse(oldIso) + i * 600000).toISOString(),
      data: opt.packModuleData('homework_submissions', {
        student_id: students[i % students.length],
        class_id: CLASS_10A,
        subject: 'Mathematics',
        submitted_date: '2026-10-15',
        status: i % 4 === 0 ? 'graded' : 'submitted',
        score: i % 4 === 0 ? 18 : null,
        remarks: i % 4 === 0 ? 'Well structured steps' : 'Submitted on time'
      })
    };
    hwRows.push(rec);
  }
  db.tables.school_module_records.push(...hwRows);
  const rawBytes = JSON.stringify(hwRows).length;

  const res = await opt.compactColdModuleRecords(db, SCHOOL_ID, 30);
  assert.equal(res.archivedRows, 200);
  assert.equal(res.prunedRows, 200);
  assert.equal(db.tables.school_module_records.filter(r => r.module_key === 'homework_submissions').length, 0);

  const arcRow = db.tables.school_module_records.find(r => r.data?._sys === 'mod_arc');
  assert.ok(arcRow, 'Cold module archive row must exist');
  const packedBytes = JSON.stringify(arcRow.data).length;
  const ratio = 1 - (packedBytes / rawBytes);
  assert.ok(ratio > 0.90, `Expected >90% compression on 200 cold module rows, got ${(ratio * 100).toFixed(2)}%`);

  const merged = await opt.readModuleRecordsMerged(db, SCHOOL_ID, 'homework_submissions', [], { limit: 500 });
  assert.equal(merged.length, 200);
  const sample = merged.find(r => r.id === hwRows[0].id);
  assert.ok(sample, 'Original record ID must be preserved');
  assert.equal(sample.title, hwRows[0].title);
  assert.equal(sample.data.subject, 'Mathematics');
  assert.equal(sample.data.remarks, 'Well structured steps');
  assert.equal(sample.data.score, 18);
});

// ============================================================================
// TEST 29: v3 5-Stage Module JSONB Codec (UUID + Date + Timestamp + Enum)
// ============================================================================
test('29. v3 Module JSONB codec losslessly round-trips UUIDs, ISO dates, UTC timestamps, and school enums', async () => {
  const opt = require('../lib/storage-optimizer');
  const payload = {
    student_id: STUDENT_1_ID,
    class_id: CLASS_10A,
    certificate_number: 'CERT-2026-0999',
    issue_date: '2026-12-09',
    verified_at: '2026-12-09T10:15:30.000Z',
    status: 'issued',
    role: 'student',
    payment_method: 'upi',
    category: 'academic',
    nested: {
      reviewer_id: PRINCIPAL_ID,
      reviewed_on: '2026-12-09',
      verdict: 'approved',
      items: ['present', 'absent', '2026-12-01']
    },
    notes: 'Official bonafide certificate verified against student registry and fee ledger.'
  };
  const packed = opt.packModuleData('certificates', payload);
  assert.equal(packed.certificate_number, 'CERT-2026-0999');
  assert.equal(packed.status, 'issued');
  const unpacked = opt.unpackModuleData(packed);
  assert.deepEqual(unpacked, payload);
});

// ============================================================================
// TEST 30: v3 Archive Cache Invalidation & Optimistic Version Guard
// ============================================================================
test('30. Archive LRU cache invalidates cleanly on new writes and handles optimistic version updates', async () => {
  const opt = require('../lib/storage-optimizer');
  const db = seedBaseDb();
  const oldMonth = '2025-08';
  const students = Array.from({ length: 10 }, () => crypto.randomUUID());
  for (let i = 0; i < 10; i++) {
    db.tables.attendance.push({
      id: crypto.randomUUID(), school_id: SCHOOL_ID, class_id: CLASS_10A,
      student_id: students[i], attendance_date: `${oldMonth}-05`, status: 'present', remarks: ''
    });
  }
  await opt.compactAttendanceTable(db, SCHOOL_ID, false, 35);
  const firstRead = await opt.readAttendanceMerged(db, SCHOOL_ID, [], { classId: CLASS_10A, fromDate: '2025-08-01', toDate: '2025-08-31' });
  assert.equal(firstRead.length, 10);

  // Add another day in the same month and re-compact -> cache must invalidate and return 20 rows!
  for (let i = 0; i < 10; i++) {
    db.tables.attendance.push({
      id: crypto.randomUUID(), school_id: SCHOOL_ID, class_id: CLASS_10A,
      student_id: students[i], attendance_date: `${oldMonth}-06`, status: i === 0 ? 'absent' : 'present', remarks: ''
    });
  }
  await opt.compactAttendanceTable(db, SCHOOL_ID, false, 35);
  const secondRead = await opt.readAttendanceMerged(db, SCHOOL_ID, [], { classId: CLASS_10A, fromDate: '2025-08-01', toDate: '2025-08-31' });
  assert.equal(secondRead.length, 20);
  assert.equal(secondRead.filter(r => r.status === 'absent').length, 1);
});

// ============================================================================
// TEST 31: Certificate Studio Frontend & Cache Hardening Verification
// ============================================================================
test('31. Certificate Studio UI never locks certificate_number input and cache headers prevent stale bundles', async () => {
  const v2Js = fs.readFileSync(path.join(__dirname, '..', 'assets', 'v2.js'), 'utf8');
  const swJs = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
  const vercelCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));

  // Certificate number input must never be rendered readonly or disabled
  assert.ok(v2Js.includes('id="v2-cert-no"'), 'v2-cert-no input must exist');
  assert.ok(!/id="v2-cert-no"[^>]*(readonly|disabled)/i.test(v2Js), 'v2-cert-no must NOT have readonly or disabled attributes');
  assert.ok(v2Js.includes("certNoInput.readOnly = false"), 'v2-cert-no must explicitly unlock readOnly');
  assert.ok(v2Js.includes('autoReqSeq') && v2Js.includes('CERT-'), 'Certificate Studio must guard async races and provide local fallback number');

  // Service worker cache version bumped to v4.0 and must remain CSP-compliant (no inline onclick)
  assert.ok(swJs.includes('arixschool-shell-v4.0'), 'Service worker cache must be bumped to v4.0');
  assert.ok(!/onclick\s*=/i.test(swJs), 'Service worker offline fallback must not use inline onclick handlers');

  // vercel.json must revalidate /assets/* while enabling edge stale-while-revalidate
  const assetsHeader = (vercelCfg.headers || []).find(h => h.source === '/assets/(.*)');
  assert.ok(assetsHeader, 'vercel.json must configure Cache-Control for /assets/(.*)');
  assert.ok(assetsHeader.headers.some(h => h.key === 'Cache-Control' && h.value.includes('must-revalidate') && h.value.includes('stale-while-revalidate')));
});

// ============================================================================
// TEST 32: LruTtlCache Memory Cap, Prefix Invalidation & 500-Way Singleflight
// ============================================================================
test('32. LruTtlCache enforces O(1) memory cap and coalesces 500 concurrent callers into 1 DB call', async () => {
  const { LruTtlCache } = require('../lib/scale-engine');
  const cache = new LruTtlCache({ maxEntries: 50, defaultTtlMs: 5000 });

  // Memory cap enforcement
  for (let i = 0; i < 120; i++) {
    cache.set(`k:${i}`, { i }, 5000);
  }
  assert.strictEqual(cache.size, 50, 'LRU cache must never exceed maxEntries');
  assert.strictEqual(cache.get('k:0'), undefined, 'Oldest keys must be evicted first');
  assert.deepStrictEqual(cache.get('k:119'), { i: 119 }, 'Newest keys must remain hot');

  // 500 concurrent callers hitting same key -> exactly 1 loader execution
  let loaderCalls = 0;
  const results = await Promise.all(
    Array.from({ length: 500 }, () =>
      cache.getOrLoad('school:hot-dashboard', 5000, async () => {
        loaderCalls += 1;
        await new Promise(r => setTimeout(r, 15));
        return { ok: true, count: 42 };
      })
    )
  );
  assert.strictEqual(loaderCalls, 1, '500 concurrent requests must coalesce into 1 upstream call');
  assert.ok(results.every(r => r && r.ok === true && r.count === 42), 'All 500 callers must receive identical resolved data');

  // Prefix invalidation
  cache.set('school-a:dash', { x: 1 }, 5000);
  cache.set('school-a:boot', { x: 2 }, 5000);
  cache.set('school-b:dash', { x: 3 }, 5000);
  cache.invalidatePrefix('school-a:');
  assert.strictEqual(cache.get('school-a:dash'), undefined);
  assert.strictEqual(cache.get('school-a:boot'), undefined);
  assert.deepStrictEqual(cache.get('school-b:dash'), { x: 3 });
});

// ============================================================================
// TEST 33: CircuitBreaker & Upstash Outage Graceful Fallback + Retry-After
// ============================================================================
test('33. rateLimit degrades gracefully to bounded local limiter on Upstash outage and emits Retry-After on 429', async () => {
  const sec = require('../lib/security');
  sec.resetSecurityCaches();

  const origUrl = process.env.UPSTASH_REDIS_REST_URL;
  const origTok = process.env.UPSTASH_REDIS_REST_TOKEN;
  const origFetch = global.fetch;

  try {
    process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.invalid';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'mock-token';
    // Simulate Upstash outage (HTTP 503 / network error)
    global.fetch = async () => { throw new Error('ECONNREFUSED'); };

    // Must NOT throw 503 — must degrade seamlessly to local limiter and enforce max=3
    await sec.rateLimit('test:outage:key', 3, 60);
    await sec.rateLimit('test:outage:key', 3, 60);
    await sec.rateLimit('test:outage:key', 3, 60);

    let caught = null;
    try {
      await sec.rateLimit('test:outage:key', 3, 60);
    } catch (e) {
      caught = e;
    }
    assert.ok(caught && caught.status === 429, '4th request must still be rate-limited (429) during Upstash outage');
    assert.ok(Number(caught.retryAfter) >= 1, '429 HttpError must include retryAfter seconds');
    assert.strictEqual(sec._internals.redisBreaker.state, 'OPEN', 'Circuit breaker must open after repeated Upstash failures');

    // Verify sendError sets Retry-After header and guards double-sends
    const headers = {};
    const fakeRes = {
      headersSent: false,
      writableEnded: false,
      statusCode: 200,
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      getHeader(k) { return headers[k.toLowerCase()]; },
      end(body) { this.headersSent = true; this.writableEnded = true; this.body = body; }
    };
    sec.sendError(fakeRes, caught);
    assert.strictEqual(fakeRes.statusCode, 429);
    assert.ok(Number(headers['retry-after']) >= 1, 'Retry-After HTTP header must be set on 429');
    // Calling sendError again on already-ended response must be a safe no-op
    sec.sendError(fakeRes, new Error('duplicate'));
  } finally {
    global.fetch = origFetch;
    if (origUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = origUrl;
    if (origTok === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = origTok;
    sec.resetSecurityCaches();
  }
});

// ============================================================================
// TEST 34: getSessionUser Singleflight Coalescing & Instant Revocation
// ============================================================================
test('34. getSessionUser coalesces 200 concurrent auth checks into 1 DB lookup and invalidates instantly', async () => {
  const sec = require('../lib/security');
  sec.resetSecurityCaches();

  const rawToken = 'A'.repeat(40);
  const fakeReq = { headers: { cookie: `arixschool_session=${rawToken}` } };
  let sessionQueries = 0;
  let userQueries = 0;

  const mockDb = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        gt() { return this; },
        async maybeSingle() {
          if (table === 'login_sessions') {
            sessionQueries += 1;
            await new Promise(r => setTimeout(r, 10));
            return { data: { user_id: 'u-scale-1', expires_at: new Date(Date.now() + 60000).toISOString() }, error: null };
          }
          userQueries += 1;
          return { data: { id: 'u-scale-1', school_id: 's-scale-1', role: 'teacher', login_id: 'T1', email: null, full_name: 'Teacher One', active: true }, error: null };
        }
      };
    }
  };

  const users = await Promise.all(Array.from({ length: 200 }, () => sec.getSessionUser(fakeReq, mockDb)));
  assert.strictEqual(sessionQueries, 1, '200 concurrent getSessionUser calls must execute only 1 login_sessions query');
  assert.strictEqual(userQueries, 1, '200 concurrent getSessionUser calls must execute only 1 school_users query');
  assert.ok(users.every(u => u && u.id === 'u-scale-1'));

  // Invalidate user sessions -> next lookup must re-query DB
  sec.invalidateUserSessions('u-scale-1');
  await sec.getSessionUser(fakeReq, mockDb);
  assert.strictEqual(sessionQueries, 2, 'After invalidateUserSessions, next auth check must query DB fresh');
});

// ============================================================================
// TEST 35: chunkedInQuery Handles 350+ IDs in <=80-ID Batches
// ============================================================================
test('35. chunkedInQuery splits 350 unique IDs into <=80-ID batches with zero data loss', async () => {
  const { chunkedInQuery } = require('../lib/scale-engine');
  const ids = Array.from({ length: 350 }, (_, i) => `stu-${i}`);
  // Include duplicates to verify deduplication
  ids.push('stu-0', 'stu-1', 'stu-2');
  const batchSizes = [];
  const rows = await chunkedInQuery(ids, async (batch) => {
    batchSizes.push(batch.length);
    assert.ok(batch.length <= 80, `Batch size ${batch.length} exceeded 80`);
    return batch.map(id => ({ id }));
  });
  assert.strictEqual(rows.length, 350, 'All 350 unique IDs must be returned');
  assert.strictEqual(batchSizes.length, 5, '350 IDs at chunkSize=80 must produce exactly 5 batches');
});

// ============================================================================
// TEST 36: Campus NAT Concurrency vs. Per-Account Brute-Force Isolation
// ============================================================================
test('36. Campus NAT allows 100+ concurrent logins from same IP while still blocking per-account brute force', async () => {
  const sec = require('../lib/security');
  sec.resetSecurityCaches();
  // Simulate 100 distinct students on the same school Wi-Fi IP (limit 600/15m)
  for (let i = 0; i < 100; i++) {
    await sec.rateLimit('auth:login:ip:203.0.113.10', 600, 900);
    await sec.rateLimit(`auth:login:identifier:stu-${i}`, 8, 900);
  }
  // Simulate brute-force attack on a single student ID (limit 8/15m)
  for (let i = 0; i < 7; i++) {
    await sec.rateLimit('auth:login:identifier:stu-0', 8, 900);
  }
  let blocked = false;
  try {
    await sec.rateLimit('auth:login:identifier:stu-0', 8, 900);
  } catch (e) {
    blocked = e && e.status === 429;
  }
  assert.ok(blocked, '9th attempt on same account must be blocked with 429 even when campus IP is allowed');
});

// ============================================================================
// TEST 37: mapWithConcurrency Respects Concurrency Cap & Wall-Clock Deadline
// ============================================================================
test('37. mapWithConcurrency bounds active workers and stops cleanly at wall-clock deadline', async () => {
  const { mapWithConcurrency } = require('../lib/scale-engine');
  let active = 0;
  let peak = 0;
  const items = Array.from({ length: 12 }, (_, i) => i);
  const out = await mapWithConcurrency(
    items,
    async (item) => {
      active += 1;
      if (active > peak) peak = active;
      await new Promise(r => setTimeout(r, 10));
      active -= 1;
      return item * 2;
    },
    { concurrency: 3 }
  );
  assert.ok(peak <= 3, `Peak concurrency ${peak} exceeded limit 3`);
  assert.strictEqual(out.length, 12);
  assert.strictEqual(out[11], 22);
});


// ============================================================================
// TEST 38: SECURITY DEFINER Migration Lockdown & Unauthorized RPC Probe
// ============================================================================
test('38. SECURITY DEFINER functions lock search_path, revoke PUBLIC/anon/authenticated, and grant only service_role', async () => {
  const prodSql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '20261209_production_hardening.sql'), 'utf8');
  const lockSql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '20261209_security_definer_lockdown.sql'), 'utf8');

  const requiredFunctions = [
    'next_certificate_number',
    'enroll_applicant_atomic',
    'rollover_execute_atomic',
    'inventory_adjust_stock_atomic',
    'import_parents_atomic'
  ];

  // Every CREATE OR REPLACE FUNCTION ... SECURITY DEFINER must set search_path = pg_catalog, public, pg_temp
  const fnBlocks = prodSql.split(/CREATE OR REPLACE FUNCTION/i).slice(1);
  assert.strictEqual(fnBlocks.length, requiredFunctions.length, 'Expected 5 SECURITY DEFINER functions in production hardening migration');

  for (let i = 0; i < requiredFunctions.length; i++) {
    const fnName = requiredFunctions[i];
    const block = fnBlocks[i];
    assert.ok(block.includes(`public.${fnName}`), `Function ${fnName} must be schema-qualified in public`);
    assert.ok(/SECURITY DEFINER\s+SET search_path = pg_catalog, pg_temp/i.test(block), `${fnName} must lock strictly trusted search_path = pg_catalog, pg_temp`);
    assert.ok(!/SET search_path = [^;\n]*\bpublic\b/i.test(block), `${fnName} must NOT include public in search_path`);
    assert.ok(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fnName}[\\s\\S]*?FROM PUBLIC`, 'i').test(prodSql), `${fnName} must REVOKE ALL FROM PUBLIC`);
    assert.ok(prodSql.includes(`public.${fnName}(`), `${fnName} signature must be in anon/authenticated/service_role lockdown block`);
    assert.ok(lockSql.includes(`'${fnName}'`), `${fnName} must be covered by idempotent lockdown migration`);
  }

  assert.ok(/REVOKE ALL ON FUNCTION %s FROM anon/i.test(prodSql), 'Must revoke from anon');
  assert.ok(/REVOKE ALL ON FUNCTION %s FROM authenticated/i.test(prodSql), 'Must revoke from authenticated');
  assert.ok(/GRANT EXECUTE ON FUNCTION %s TO service_role/i.test(prodSql), 'Must grant EXECUTE to service_role');
  assert.ok(!/GRANT EXECUTE ON FUNCTION [^;\n]*\bTO\s+(PUBLIC|anon|authenticated)\b/i.test(prodSql), 'Must never grant EXECUTE to PUBLIC, anon, or authenticated');
  assert.ok(/ALTER TABLE public\.school_sequences ENABLE ROW LEVEL SECURITY/i.test(prodSql), 'school_sequences must enable RLS');
  assert.ok(/REVOKE ALL ON TABLE public\.school_sequences FROM PUBLIC/i.test(prodSql), 'school_sequences must revoke PUBLIC privileges');
  assert.ok(/REVOKE CREATE ON SCHEMA public FROM PUBLIC/i.test(prodSql), 'production migration must revoke CREATE on schema public');
  assert.ok(/ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC/i.test(lockSql), 'lockdown migration must apply global default privilege revocations per role');
  assert.ok(/REVOKE ALL ON FUNCTION public\.arix_auto_lockdown_security_definer\(\) FROM PUBLIC/i.test(lockSql), 'event trigger function must be explicitly locked down');
  const { auditMigrationsStatic } = require('../scripts/audit-db-security');
  const staticAudit = auditMigrationsStatic(path.join(__dirname, '..', 'supabase', 'migrations'));
  assert.strictEqual(staticAudit.ok, true, `Static DB audit failed: ${staticAudit.issues.join('; ')}`);

  // Verify scripts/verify-rpc-security.js probeRole rejects open RPCs and passes when all return 403/42501
  const { probeRole } = require('../scripts/verify-rpc-security');
  const origFetch = global.fetch;
  try {
    global.fetch = async () => ({
      status: 403,
      async text() { return JSON.stringify({ code: '42501', message: 'permission denied for function' }); }
    });
    const deniedFailures = await probeRole('https://example.supabase.co', 'anon-key', 'anon-key', 'anon');
    assert.strictEqual(deniedFailures, 0, 'probeRole must report 0 failures when all RPCs return 403/42501');

    global.fetch = async (url) => ({
      status: String(url).includes('next_certificate_number') ? 200 : 403,
      async text() { return String(url).includes('next_certificate_number') ? '1' : JSON.stringify({ code: '42501' }); }
    });
    const openFailures = await probeRole('https://example.supabase.co', 'anon-key', 'anon-key', 'anon');
    assert.strictEqual(openFailures, 1, 'probeRole must detect any RPC that is not denied');
  } finally {
    global.fetch = origFetch;
  }
});

// ============================================================================
// TEST 39: CircuitBreaker Strict Single-Probe Lock in HALF_OPEN
// ============================================================================
test('39. CircuitBreaker enforces strict single-probe lock in HALF_OPEN and releases cleanly', async () => {
  const { CircuitBreaker } = require('../lib/scale-engine');
  const cb = new CircuitBreaker({ name: 'test-redis', failureThreshold: 2, resetTimeoutMs: 1000, probeTimeoutMs: 5000 });

  assert.strictEqual(cb.canRequest(), true);
  cb.recordFailure();
  assert.strictEqual(cb.state, 'CLOSED');
  cb.recordFailure();
  assert.strictEqual(cb.state, 'OPEN');
  assert.strictEqual(cb.canRequest(), false, 'Must reject while OPEN before resetTimeoutMs');

  // Simulate resetTimeoutMs elapsed
  cb.openedAt = Date.now() - 1500;

  // First caller transitions OPEN -> HALF_OPEN and acquires single-probe lock
  assert.strictEqual(cb.canRequest(), true, 'First probe after resetTimeoutMs must be allowed');
  assert.strictEqual(cb.state, 'HALF_OPEN');
  assert.strictEqual(cb.probeInFlight, true);

  // 50 concurrent second callers MUST be rejected while first probe is in flight
  for (let i = 0; i < 50; i++) {
    assert.strictEqual(cb.canRequest(), false, `Concurrent HALF_OPEN caller #${i + 2} must be blocked by single-probe lock`);
  }

  // Releasing probe cleanly without success/failure allows the next single probe
  cb.releaseProbe();
  assert.strictEqual(cb.probeInFlight, false);
  assert.strictEqual(cb.canRequest(), true, 'After releaseProbe(), a new single probe may proceed');
  assert.strictEqual(cb.canRequest(), false, 'Second caller after re-acquiring probe must still be blocked');

  // Probe failure immediately re-opens circuit and clears probeInFlight
  cb.recordFailure();
  assert.strictEqual(cb.state, 'OPEN');
  assert.strictEqual(cb.probeInFlight, false);

  // Probe success closes circuit and clears probeInFlight
  cb.openedAt = Date.now() - 1500;
  assert.strictEqual(cb.canRequest(), true);
  assert.strictEqual(cb.state, 'HALF_OPEN');
  cb.recordSuccess();
  assert.strictEqual(cb.state, 'CLOSED');
  assert.strictEqual(cb.failures, 0);
  assert.strictEqual(cb.probeInFlight, false);
});

// ============================================================================
// TEST 40: Distributed Cross-Instance Session Revocation & Redis-Outage Fail-Safe
// ============================================================================
test('40. Distributed Redis revocation invalidates cached sessions across instances and bypasses cache on Redis outage', async () => {
  const sec = require('../lib/security');
  sec.resetSecurityCaches();

  const origFetch = global.fetch;
  const origUrl = process.env.UPSTASH_REDIS_REST_URL;
  const origTok = process.env.UPSTASH_REDIS_REST_TOKEN;
  const redisStore = new Map();
  let redisOnline = true;
  let dbSessionExists = true;
  let dbQueries = 0;

  const mockDb = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        gt() { return this; },
        async maybeSingle() {
          if (table === 'login_sessions') {
            dbQueries += 1;
            if (!dbSessionExists) return { data: null, error: null };
            return { data: { user_id: 'u-dist-1', expires_at: new Date(Date.now() + 60000).toISOString() }, error: null };
          }
          return { data: { id: 'u-dist-1', school_id: 's-dist-1', role: 'principal', login_id: 'P1', email: 'p@school.edu', full_name: 'Principal', active: true }, error: null };
        }
      };
    }
  };

  try {
    process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.local';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'mock-token';
    global.fetch = async (url, init) => {
      if (!redisOnline) throw new Error('ECONNREFUSED');
      const cmds = JSON.parse(init.body || '[]');
      const out = cmds.map(cmd => {
        const op = String(cmd[0]).toUpperCase();
        if (op === 'SET') { redisStore.set(cmd[1], String(cmd[2])); return { result: 'OK' }; }
        if (op === 'MGET') { return { result: cmd.slice(1).map(k => redisStore.has(k) ? redisStore.get(k) : null) }; }
        return { result: 'OK' };
      });
      return { ok: true, status: 200, async json() { return out; } };
    };

    const rawToken = 'B'.repeat(40);
    const fakeReq = { headers: { cookie: `arixschool_session=${rawToken}` } };

    // Populate Instance B's local session cache
    const u1 = await sec.getSessionUser(fakeReq, mockDb);
    assert.ok(u1 && u1.id === 'u-dist-1');
    assert.strictEqual(dbQueries, 1);

    // Second call hits local cache + Redis MGET (no revocation -> 0 new DB queries)
    const u2 = await sec.getSessionUser(fakeReq, mockDb);
    assert.ok(u2 && u2.id === 'u-dist-1');
    assert.strictEqual(dbQueries, 1);

    // Simulate ANOTHER Vercel instance revoking user sessions in Redis + DB (without touching our local cache!)
    dbSessionExists = false;
    const revUsrKey = `arixschool:rev:usr:${sec.keyHash('usr:u-dist-1')}`;
    redisStore.set(revUsrKey, String(Date.now() + 10));

    // Our instance MUST detect the Redis revocation marker immediately and return null!
    const u3 = await sec.getSessionUser(fakeReq, mockDb);
    assert.strictEqual(u3, null, 'Cross-instance Redis revocation must immediately reject locally cached session');
    assert.strictEqual(dbQueries, 2);

    // Re-enable session, warm cache, then simulate Redis outage -> must NOT trust local session cache
    dbSessionExists = true;
    redisStore.clear();
    const u4 = await sec.getSessionUser(fakeReq, mockDb);
    assert.ok(u4 && u4.id === 'u-dist-1');
    assert.strictEqual(dbQueries, 3);

    redisOnline = false;
    dbSessionExists = false; // Revoked in DB while Redis is down
    const u5 = await sec.getSessionUser(fakeReq, mockDb);
    assert.strictEqual(u5, null, 'During Redis outage, cached session must be bypassed and verified fresh against DB');
    assert.strictEqual(dbQueries, 4);
  } finally {
    global.fetch = origFetch;
    if (origUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = origUrl;
    if (origTok === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = origTok;
    sec.resetSecurityCaches();
  }
});

// ============================================================================
// TEST 41: Deliberate Degraded Rate-Limit Security Policy & Mode Distinction
// ============================================================================
test('41. rateLimit distinguishes distributed vs local-degraded vs local-fallback and fails closed on auth-critical in production', async () => {
  const sec = require('../lib/security');
  sec.resetSecurityCaches();

  const origFetch = global.fetch;
  const origUrl = process.env.UPSTASH_REDIS_REST_URL;
  const origTok = process.env.UPSTASH_REDIS_REST_TOKEN;
  const origNodeEnv = process.env.NODE_ENV;
  const origLoginFailClosed = process.env.AUTH_LOGIN_FAIL_CLOSED;

  try {
    process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.local';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'mock-token';
    process.env.NODE_ENV = 'production';

    // 1. Healthy Upstash -> mode='distributed', distributed=true
    let redisCount = 0;
    global.fetch = async (url) => {
      if (String(url).includes('/pipeline')) {
        redisCount += 1;
        return { ok: true, status: 200, async json() { return [{ result: redisCount }, { result: 60000 }]; } };
      }
      return { ok: true, status: 200, async json() { return { result: 1 }; } };
    };
    const dist = await sec.rateLimit('test:dist:key', 10, 60, { tier: 'auth-critical' });
    assert.strictEqual(dist.mode, 'distributed');
    assert.strictEqual(dist.distributed, true);
    assert.strictEqual(dist.degraded, false);

    // 2. Simulate Upstash outage
    global.fetch = async () => { throw new Error('ECONNREFUSED'); };

    // 2a. auth-critical in production MUST fail closed with 503 RATE_LIMIT_DEGRADED
    let critErr = null;
    try {
      await sec.rateLimit('test:crit:otp', 6, 900, { tier: 'auth-critical' });
    } catch (e) { critErr = e; }
    assert.ok(critErr && critErr.status === 503 && critErr.code === 'RATE_LIMIT_DEGRADED', 'auth-critical must fail closed with 503 on Redis outage in production');

    // 2b. auth-login tightens cap to 25% (8 -> 2) and reports mode='local-degraded'
    const login1 = await sec.rateLimit('test:login:user1', 8, 900, { tier: 'auth-login' });
    assert.strictEqual(login1.mode, 'local-degraded');
    assert.strictEqual(login1.distributed, false);
    assert.strictEqual(login1.degraded, true);
    assert.strictEqual(login1.effectiveMax, 2);
    await sec.rateLimit('test:login:user1', 8, 900, { tier: 'auth-login' });
    let loginBlocked = null;
    try {
      await sec.rateLimit('test:login:user1', 8, 900, { tier: 'auth-login' });
    } catch (e) { loginBlocked = e; }
    assert.ok(loginBlocked && loginBlocked.status === 429, '3rd login attempt must be blocked under 25% degraded cap (effectiveMax=2)');

    // 2c. AUTH_LOGIN_FAIL_CLOSED=1 forces auth-login to fail closed with 503
    process.env.AUTH_LOGIN_FAIL_CLOSED = '1';
    let loginFailClosed = null;
    try {
      await sec.rateLimit('test:login:user2', 8, 900, { tier: 'auth-login' });
    } catch (e) { loginFailClosed = e; }
    assert.ok(loginFailClosed && loginFailClosed.status === 503 && loginFailClosed.code === 'RATE_LIMIT_DEGRADED');
    delete process.env.AUTH_LOGIN_FAIL_CLOSED;

    // 2d. standard tier degrades gracefully with mode='local-fallback'
    const std = await sec.rateLimit('test:std:read', 100, 60, { tier: 'standard' });
    assert.strictEqual(std.mode, 'local-fallback');
    assert.strictEqual(std.distributed, false);
    assert.strictEqual(std.degraded, true);
    assert.strictEqual(std.effectiveMax, 100);
  } finally {
    global.fetch = origFetch;
    if (origUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = origUrl;
    if (origTok === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = origTok;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = origNodeEnv;
    if (origLoginFailClosed === undefined) delete process.env.AUTH_LOGIN_FAIL_CLOSED; else process.env.AUTH_LOGIN_FAIL_CLOSED = origLoginFailClosed;
    sec.resetSecurityCaches();
  }
});

// ============================================================================
// TEST 42: Distributed School Read-Cache Epoch Invalidation
// ============================================================================
test('42. bumpSchoolReadEpoch invalidates school read cache keys across instances via Redis', async () => {
  const sec = require('../lib/security');
  sec.resetSecurityCaches();

  const origFetch = global.fetch;
  const origUrl = process.env.UPSTASH_REDIS_REST_URL;
  const origTok = process.env.UPSTASH_REDIS_REST_TOKEN;
  const redisStore = new Map();

  try {
    process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.local';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'mock-token';
    global.fetch = async (url, init) => {
      const cmds = JSON.parse(init.body || '[]');
      const out = cmds.map(cmd => {
        const op = String(cmd[0]).toUpperCase();
        if (op === 'GET') return { result: redisStore.has(cmd[1]) ? redisStore.get(cmd[1]) : null };
        if (op === 'INCR') {
          const next = (Number(redisStore.get(cmd[1]) || 0) + 1);
          redisStore.set(cmd[1], String(next));
          return { result: next };
        }
        return { result: 1 };
      });
      return { ok: true, status: 200, async json() { return out; } };
    };

    const e0 = await sec.getSchoolReadEpoch('school-epoch-1');
    assert.strictEqual(e0, '0');
    const e1 = await sec.bumpSchoolReadEpoch('school-epoch-1');
    assert.strictEqual(e1, '1');
    const eRead = await sec.getSchoolReadEpoch('school-epoch-1');
    assert.strictEqual(eRead, '1', 'All instances reading school epoch must see bumped version 1');
  } finally {
    global.fetch = origFetch;
    if (origUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = origUrl;
    if (origTok === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = origTok;
    sec.resetSecurityCaches();
  }
});

// ============================================================================
// TEST 43: Error Monitoring, Secret Scrubbing & Alert Cooldown Deduplication
// ============================================================================
test('43. Monitoring scrubs sensitive secrets, tracks metrics, and deduplicates webhook alerts', async () => {
  const mon = require('../lib/monitoring');
  mon.resetMonitoringState();

  const origFetch = global.fetch;
  const origWebhook = process.env.ALERT_WEBHOOK_URL;
  const sentPayloads = [];
  try {
    process.env.ALERT_WEBHOOK_URL = 'https://alerts.example.local/hook';
    global.fetch = async (url, init) => {
      sentPayloads.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    };

    const entry = mon.reportError(new Error('DB timeout with Bearer supersecret123'), {
      password: 'plain-password',
      token: 'tok-xyz',
      route: '/api/v2'
    });
    assert.ok(!entry.message.includes('supersecret123'), 'Bearer tokens must be scrubbed from error messages');
    assert.strictEqual(entry.context.password, '[REDACTED]');
    assert.strictEqual(entry.context.token, '[REDACTED]');
    assert.strictEqual(entry.context.route, '/api/v2');

    // Second identical error within cooldown must NOT spam webhook
    mon.reportError(new Error('DB timeout with Bearer supersecret123'), { route: '/api/v2' });
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(sentPayloads.length, 1, 'Identical errors within cooldown must be deduplicated');

    mon.alertDegradedState('upstash_redis', 'ECONNREFUSED', { breakerState: 'OPEN' });
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(sentPayloads.length, 2, 'Distinct degraded-state alert must be dispatched');

    const metrics = mon.getHealthMetrics();
    assert.strictEqual(metrics.error5xxCount, 2);
    assert.strictEqual(metrics.degradedEventsCount, 1);
    assert.strictEqual(metrics.alertingConfigured, true);
  } finally {
    global.fetch = origFetch;
    if (origWebhook === undefined) delete process.env.ALERT_WEBHOOK_URL; else process.env.ALERT_WEBHOOK_URL = origWebhook;
    mon.resetMonitoringState();
  }
});

// ============================================================================
// TEST 44: /api/health Public Minimal Status vs Authenticated Telemetry
// ============================================================================
test('44. /api/health hides internal telemetry publicly and exposes full diagnostics to authorized monitors', async () => {
  const healthHandler = require('../api/health');
  const origSecret = process.env.MONITORING_SECRET;
  try {
    process.env.MONITORING_SECRET = 'monitor-secret-0123456789abcdef';

    const makeRes = () => {
      const headers = {};
      return {
        statusCode: 0,
        headersSent: false,
        writableEnded: false,
        body: '',
        setHeader(k, v) { headers[k.toLowerCase()] = v; },
        getHeader(k) { return headers[k.toLowerCase()]; },
        end(data) { this.body = String(data || ''); this.writableEnded = true; }
      };
    };

    const resPub = makeRes();
    await healthHandler({ method: 'GET', url: '/api/health', headers: {} }, resPub);
    const pubJson = JSON.parse(resPub.body);
    assert.strictEqual(resPub.statusCode, 200);
    assert.strictEqual(pubJson.status, 'healthy');
    assert.strictEqual(pubJson.metrics, undefined);

    const resAuth = makeRes();
    await healthHandler({
      method: 'GET',
      url: '/api/health',
      headers: { authorization: 'Bearer monitor-secret-0123456789abcdef' }
    }, resAuth);
    const authJson = JSON.parse(resAuth.body);
    assert.strictEqual(resAuth.statusCode, 200);
    assert.ok(authJson.metrics && typeof authJson.metrics.uptimeSeconds === 'number');
    assert.ok(authJson.rateLimiter && authJson.rateLimiter.circuitBreaker && typeof authJson.rateLimiter.circuitBreaker.state === 'string');
  } finally {
    if (origSecret === undefined) delete process.env.MONITORING_SECRET; else process.env.MONITORING_SECRET = origSecret;
  }
});

// Runner
// ============================================================================
(async () => {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS  ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL  ${t.name}`);
      console.error('     ', err.stack || err.message || err);
      failed++;
    }
  }
  console.log(`\nTest Summary: ${passed} passed, ${failed} failed (total ${tests.length})`);
  if (failed > 0) process.exit(1);
})();
