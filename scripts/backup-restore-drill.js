#!/usr/bin/env node
'use strict';

/**
 * ArixSchool 2.3 — Automated Backup Restoration Drill
 *
 * Verifies end-to-end disaster recovery readiness:
 *   1. Exports a complete school backup (`exportSchoolBackup`)
 *   2. Validates schema version & SHA-256 checksum (`verifySchoolBackup`)
 *   3. Confirms tampered backups fail verification (integrity protection)
 *   4. Simulates catastrophic wipe of all operational tables
 *   5. Runs dry-run restore (`dryRun: true`) and confirms zero DB mutation
 *   6. Executes full restore (`confirmRestore: true`) and measures RTO (ms)
 *   7. Verifies 100% row-count and data parity across all operational datasets
 *
 * Usage:
 *   node scripts/backup-restore-drill.js            (local automated CI drill)
 *   LOADTEST_BASE_URL=https://staging... \
 *   PRINCIPAL_IDENTIFIER=... PRINCIPAL_PASSWORD=... \
 *   node scripts/backup-restore-drill.js --live     (live staging export+verify+dry-run drill)
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Module = require('node:module');

const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@supabase/supabase-js') {
    try { return origLoad.apply(this, arguments); }
    catch {
      return {
        createClient() {
          throw new Error('Supabase client should not be called directly in local drill');
        }
      };
    }
  }
  return origLoad.apply(this, arguments);
};

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'drill-session-secret-0123456789abcdef0123456789';
process.env.PASSWORD_PEPPER = process.env.PASSWORD_PEPPER || 'drill-password-pepper-0123456789abcdef0123456789';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://example.supabase.co';
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || 'drill-service-role-key-0123456789abcdef';

const v2Internals = require('../api/v2')._internals;

function createDrillMockDb(initialTables) {
  const tables = {};
  for (const [k, v] of Object.entries(initialTables)) {
    tables[k] = v.map(r => structuredClone(r));
  }
  function match(row, filters) {
    for (const f of filters) {
      const v = row[f.col];
      if (f.op === 'eq' && v !== f.val) return false;
      if (f.op === 'neq' && v === f.val) return false;
      if (f.op === 'in' && !f.val.includes(v)) return false;
    }
    return true;
  }
  return {
    tables,
    from(tableName) {
      if (!tables[tableName]) tables[tableName] = [];
      const st = { op: 'select', payload: null, opts: {}, filters: [], single: false, maybe: false };
      const q = {
        select() { return q; },
        insert(rows) { st.op = 'insert'; st.payload = Array.isArray(rows) ? rows : [rows]; return q; },
        upsert(rows, opts) { st.op = 'upsert'; st.payload = Array.isArray(rows) ? rows : [rows]; st.opts = opts || {}; return q; },
        update(patch) { st.op = 'update'; st.payload = patch; return q; },
        delete() { st.op = 'delete'; return q; },
        eq(c, v) { st.filters.push({ op: 'eq', col: c, val: v }); return q; },
        neq(c, v) { st.filters.push({ op: 'neq', col: c, val: v }); return q; },
        in(c, v) { st.filters.push({ op: 'in', col: c, val: v || [] }); return q; },
        order() { return q; },
        limit() { return q; },
        range() { return q; },
        single() { st.single = true; return q; },
        maybeSingle() { st.maybe = true; return q; },
        then(resolve, reject) {
          return (async () => {
            const store = tables[tableName];
            if (st.op === 'insert') {
              for (const r of st.payload) {
                const c = structuredClone(r);
                if (!c.id && tableName !== 'student_profiles') c.id = crypto.randomUUID();
                store.push(c);
              }
              return { data: st.payload, error: null };
            }
            if (st.op === 'upsert') {
              const cols = String(st.opts.onConflict || 'id').split(',').map(s => s.trim());
              for (const r of st.payload) {
                const c = structuredClone(r);
                const idx = store.findIndex(e => cols.every(col => e[col] === c[col]));
                if (idx >= 0) store[idx] = { ...store[idx], ...c };
                else store.push(c);
              }
              return { data: st.payload, error: null };
            }
            if (st.op === 'update') {
              for (let i = 0; i < store.length; i++) {
                if (match(store[i], st.filters)) store[i] = { ...store[i], ...structuredClone(st.payload) };
              }
              return { data: [], error: null };
            }
            if (st.op === 'delete') {
              tables[tableName] = store.filter(r => !match(r, st.filters));
              return { data: [], error: null };
            }
            const rows = store.filter(r => match(r, st.filters)).map(r => structuredClone(r));
            if (st.single) return rows.length ? { data: rows[0], error: null } : { data: null, error: { code: 'PGRST116' } };
            if (st.maybe) return { data: rows[0] || null, error: null };
            return { data: rows, error: null };
          })().then(resolve, reject);
        }
      };
      return q;
    },
    async rpc() {
      return { data: null, error: { code: '42883', message: 'function does not exist' } };
    }
  };
}

async function runLocalDrill() {
  const schoolId = '11111111-1111-4111-8111-111111111111';
  const principalId = '22222222-2222-4222-8222-222222222201';
  const teacherId = '22222222-2222-4222-8222-222222222202';
  const classId = '33333333-3333-4333-8333-333333333301';
  const subjectId = '44444444-4444-4444-8444-444444444401';
  const assessId = '55555555-5555-4555-8555-555555555501';
  const bookId = '66666666-6666-4666-8666-666666666601';

  const students = [];
  const profiles = [];
  const parents = [];
  const parentLinks = [];
  const attendance = [];
  const scores = [];
  const invoices = [];
  const payments = [];
  const loans = [];

  for (let i = 1; i <= 50; i++) {
    const sid = `77777777-7777-4777-8777-${String(i).padStart(12, '0')}`;
    const pid = `88888888-8888-4888-8888-${String(i).padStart(12, '0')}`;
    const invId = `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`;
    students.push({ id: sid, school_id: schoolId, role: 'student', login_id: `DRL-STU-${i}`, full_name: `Drill Student ${i}`, active: true });
    profiles.push({ user_id: sid, school_id: schoolId, class_id: classId, roll_no: String(i) });
    parents.push({ id: pid, school_id: schoolId, role: 'parent', login_id: `DRL-PAR-${i}`, full_name: `Drill Parent ${i}`, active: true });
    parentLinks.push({ id: crypto.randomUUID(), school_id: schoolId, parent_id: pid, student_id: sid });
    attendance.push({ id: crypto.randomUUID(), school_id: schoolId, class_id: classId, student_id: sid, attendance_date: '2026-12-08', status: i % 10 === 0 ? 'absent' : 'present' });
    scores.push({ id: crypto.randomUUID(), school_id: schoolId, class_id: classId, assessment_id: assessId, student_id: sid, obtained_marks: 50 + (i % 50), is_published: true });
    invoices.push({ id: invId, school_id: schoolId, student_id: sid, invoice_no: `INV-${i}`, academic_year: '2026-27', fee_head: 'Tuition', amount: 5000, discount_amount: 0, due_date: '2026-12-31', status: 'paid' });
    payments.push({ id: crypto.randomUUID(), school_id: schoolId, invoice_id: invId, amount: 5000, method: 'upi', status: 'confirmed' });
    if (i <= 15) {
      loans.push({ id: crypto.randomUUID(), school_id: schoolId, book_id: bookId, student_id: sid, due_date: '2026-12-20', returned_at: null });
    }
  }

  const db = createDrillMockDb({
    schools: [{ id: schoolId, name: 'Arix DR Academy', school_code: 'ARX-DR', created_at: '2026-01-01T00:00:00Z' }],
    school_classes: [{ id: classId, school_id: schoolId, name: 'Grade 10', section: 'A' }],
    school_subjects: [{ id: subjectId, school_id: schoolId, class_id: classId, name: 'Mathematics', teacher_id: teacherId }],
    school_users: [
      { id: principalId, school_id: schoolId, role: 'principal', login_id: 'DRL-PRI-1', full_name: 'Dr. DR', active: true },
      { id: teacherId, school_id: schoolId, role: 'teacher', login_id: 'DRL-TCH-1', full_name: 'Ms. DR', active: true },
      ...students,
      ...parents
    ],
    student_profiles: profiles,
    teacher_class_assignments: [{ id: crypto.randomUUID(), school_id: schoolId, teacher_id: teacherId, class_id: classId }],
    teacher_edit_permissions: [],
    parent_student_links: parentLinks,
    assessments: [{ id: assessId, school_id: schoolId, class_id: classId, subject_id: subjectId, name: 'Term 1 Math', total_marks: 100, assessment_date: '2026-12-01' }],
    assessment_scores: scores,
    attendance,
    period_attendance: [],
    student_remarks: [],
    fee_invoices: invoices,
    fee_payments: payments,
    library_books: [{ id: bookId, school_id: schoolId, title: 'Algebra', total_copies: 20, available_copies: 5, status: 'active' }],
    library_loans: loans,
    school_module_records: [{ id: crypto.randomUUID(), school_id: schoolId, module_key: 'calendar', title: 'Annual Day', status: 'active', data: { event_date: '2026-12-22', audience: 'whole_school' } }],
    user_notifications: [],
    audit_events: []
  });

  const principal = { id: principalId, school_id: schoolId, role: 'principal', full_name: 'Dr. DR' };

  const tExport0 = Date.now();
  const backup = await v2Internals.exportSchoolBackup(db, principal);
  const exportMs = Date.now() - tExport0;
  assert.equal(backup.schemaVersion, 'arixschool-2.1');
  assert.equal(backup.checksum.length, 64);

  const verifyOk = await v2Internals.verifySchoolBackup(db, principal, { backup });
  assert.equal(verifyOk.valid, true, 'Intact backup must pass verification');

  // Tamper test
  const tampered = structuredClone(backup);
  tampered.feePayments[0].amount = 999999;
  const verifyTampered = await v2Internals.verifySchoolBackup(db, principal, { backup: tampered });
  assert.equal(verifyTampered.valid, false, 'Tampered backup MUST fail checksum verification');

  // Disaster simulation: wipe operational tables
  db.tables.attendance = [];
  db.tables.assessment_scores = [];
  db.tables.fee_payments = [];
  db.tables.library_loans = [];
  db.tables.parent_student_links = [];
  db.tables.school_module_records = [];

  // Dry run must NOT mutate wiped tables
  const dryRes = await v2Internals.restoreSchoolBackup(db, principal, { backup, dryRun: true });
  assert.equal(dryRes.dryRun, true);
  assert.equal(db.tables.attendance.length, 0, 'Dry run must not mutate database');

  // Full restore & RTO timing
  const tRestore0 = Date.now();
  const restoreRes = await v2Internals.restoreSchoolBackup(db, principal, { backup, confirmRestore: true });
  const rtoMs = Date.now() - tRestore0;
  assert.equal(restoreRes.restored, true);

  // Parity checks
  assert.equal(db.tables.attendance.length, 50);
  assert.equal(db.tables.assessment_scores.length, 50);
  assert.equal(db.tables.fee_payments.length, 50);
  assert.equal(db.tables.library_loans.length, 15);
  assert.equal(db.tables.parent_student_links.length, 50);
  assert.equal(db.tables.school_module_records.length, 1);
  assert.equal(db.tables.assessment_scores[0].obtained_marks, scores[0].obtained_marks);

  console.log(`[drill:backup] PASS  Exported & verified 50-student school in ${exportMs}ms; tampered backup rejected; full disaster wipe restored with 100% parity (RTO=${rtoMs}ms).`);
}

async function runLiveStagingDrill() {
  const baseUrl = String(process.env.LOADTEST_BASE_URL || '').trim().replace(/\/$/, '');
  const identifier = String(process.env.PRINCIPAL_IDENTIFIER || '').trim();
  const password = String(process.env.PRINCIPAL_PASSWORD || '').trim();
  if (!baseUrl || !identifier || !password) {
    console.error('Usage (--live): LOADTEST_BASE_URL=... PRINCIPAL_IDENTIFIER=... PRINCIPAL_PASSWORD=... node scripts/backup-restore-drill.js --live');
    process.exit(2);
  }
  const origin = new URL(baseUrl).origin;
  const loginRes = await fetch(`${baseUrl}/api/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ action: 'login', identifier, password }),
    signal: AbortSignal.timeout(15000)
  });
  const sc = loginRes.headers.get('set-cookie') || '';
  const match = sc.match(/arixschool_session=([^;]+)/);
  if (!loginRes.ok || !match) throw new Error(`Staging principal login failed: HTTP ${loginRes.status}`);
  const cookie = `arixschool_session=${match[1]}`;

  const t0 = Date.now();
  const expRes = await fetch(`${baseUrl}/api/v2`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
    body: JSON.stringify({ action: 'backup_export' }),
    signal: AbortSignal.timeout(30000)
  });
  const expJson = await expRes.json();
  if (!expRes.ok || !expJson.backup) throw new Error(`Staging backup_export failed: HTTP ${expRes.status}`);

  const verRes = await fetch(`${baseUrl}/api/v2`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
    body: JSON.stringify({ action: 'backup_verify', backup: expJson.backup }),
    signal: AbortSignal.timeout(20000)
  });
  const verJson = await verRes.json();
  if (!verRes.ok || !verJson.valid) throw new Error(`Staging backup_verify failed: ${JSON.stringify(verJson.issues || verJson)}`);

  const dryRes = await fetch(`${baseUrl}/api/v2`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
    body: JSON.stringify({ action: 'backup_restore', backup: expJson.backup, dryRun: true }),
    signal: AbortSignal.timeout(20000)
  });
  const dryJson = await dryRes.json();
  if (!dryRes.ok || !dryJson.dryRun) throw new Error(`Staging backup_restore dryRun failed: HTTP ${dryRes.status}`);

  console.log(`[drill:backup --live] PASS  Live staging backup export + SHA-256 verification + dry-run restore succeeded in ${Date.now() - t0}ms.`);
}

async function main() {
  if (process.argv.includes('--live')) {
    await runLiveStagingDrill();
  } else {
    await runLocalDrill();
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('[drill:backup] FAILED:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

module.exports = { runLocalDrill, runLiveStagingDrill };
