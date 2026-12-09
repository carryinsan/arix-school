#!/usr/bin/env node
'use strict';

/**
 * ArixSchool 2.3 — Large-School Scale & Database Hot-Path Benchmark
 *
 * Benchmarks realistic large-school workloads (2,500 students, 120 teachers,
 * 80 classes, 50,000 attendance rows, 25,000 assessment scores, 10,000
 * notifications, 5,000 module records) against ArixSchool's production engines:
 *   1. chunkedInQuery <=80-ID PostgREST batching across 2,500 student IDs
 *   2. gradebookLoad latency for a 60-student class with 10 assessments
 *   3. todayDashboard latency for principal, teacher, and parent roles
 *   4. studentProfile360 latency
 *   5. Storage optimizer bit-packed attendance archival ratio & throughput
 *   6. Storage optimizer Brotli audit log compaction ratio & throughput
 *
 * Enforces strict latency and compression budgets so performance regressions
 * fail CI before commercial release.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Module = require('node:module');

const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@supabase/supabase-js') {
    try { return origLoad.apply(this, arguments); }
    catch { return { createClient() { throw new Error('Offline benchmark'); } }; }
  }
  return origLoad.apply(this, arguments);
};

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'bench-session-secret-0123456789abcdef0123456789';
process.env.PASSWORD_PEPPER = process.env.PASSWORD_PEPPER || 'bench-password-pepper-0123456789abcdef0123456789';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://example.supabase.co';
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || 'bench-service-role-key-0123456789abcdef';

const { chunkedInQuery, LruTtlCache } = require('../lib/scale-engine');
const { packAttendanceMonth, unpackAttendanceMonth, packAuditBatch, unpackAuditBatch } = require('../lib/storage-optimizer');
const v2Internals = require('../api/v2')._internals;

function makeUuid(prefix, idx) {
  return `${prefix}-${String(idx).padStart(12, '0')}`;
}

function createIndexedLargeMockDb() {
  const schoolId = '11111111-1111-4111-8111-111111111111';
  const principalId = makeUuid('22222222-2222-4222-8222', 0);

  const classes = [];
  for (let c = 1; c <= 80; c++) {
    classes.push({ id: makeUuid('33333333-3333-4333-8333', c), school_id: schoolId, name: `Grade ${Math.ceil(c / 8)}`, section: String.fromCharCode(65 + ((c - 1) % 8)) });
  }

  const teachers = [];
  const teacherAssignments = [];
  for (let t = 1; t <= 120; t++) {
    const tid = makeUuid('44444444-4444-4444-8444', t);
    teachers.push({ id: tid, school_id: schoolId, role: 'teacher', login_id: `TCH-${t}`, full_name: `Teacher ${t}`, active: true });
    teacherAssignments.push({ id: crypto.randomUUID(), school_id: schoolId, teacher_id: tid, class_id: classes[(t - 1) % classes.length].id });
  }

  const subjects = [];
  const assessments = [];
  for (let s = 1; s <= 10; s++) {
    const subId = makeUuid('55555555-5555-4555-8555', s);
    subjects.push({ id: subId, school_id: schoolId, class_id: classes[0].id, name: `Subject ${s}`, teacher_id: teachers[0].id });
    assessments.push({ id: makeUuid('66666666-6666-4666-8666', s), school_id: schoolId, class_id: classes[0].id, subject_id: subId, name: `Exam ${s}`, total_marks: 100, assessment_date: '2026-12-01', assessment_type: 'exam' });
  }

  const students = [];
  const profiles = [];
  const parents = [];
  const parentLinks = [];
  const scores = [];
  const attendance = [];

  for (let i = 1; i <= 2500; i++) {
    const sid = makeUuid('77777777-7777-4777-8777', i);
    const cid = i <= 60 ? classes[0].id : classes[(i % 79) + 1].id;
    students.push({ id: sid, school_id: schoolId, role: 'student', login_id: `STU-${i}`, full_name: `Student ${i}`, active: true });
    profiles.push({ user_id: sid, school_id: schoolId, class_id: cid, roll_no: String(i) });

    if (i <= 100) {
      const pid = makeUuid('88888888-8888-4888-8888', i);
      parents.push({ id: pid, school_id: schoolId, role: 'parent', login_id: `PAR-${i}`, full_name: `Parent ${i}`, active: true });
      parentLinks.push({ id: crypto.randomUUID(), school_id: schoolId, parent_id: pid, student_id: sid });
    }

    // 20 attendance days per student = 50,000 rows
    for (let d = 1; d <= 20; d++) {
      attendance.push({
        id: `${i}-${d}`,
        school_id: schoolId,
        class_id: cid,
        student_id: sid,
        attendance_date: `2026-11-${String(d).padStart(2, '0')}`,
        status: (i + d) % 15 === 0 ? 'absent' : 'present'
      });
    }

    // 10 scores per student = 25,000 rows
    for (let a = 0; a < 10; a++) {
      scores.push({
        id: `${i}-a${a}`,
        school_id: schoolId,
        class_id: cid,
        assessment_id: assessments[a].id,
        student_id: sid,
        obtained_marks: 45 + ((i + a * 7) % 55),
        is_published: true
      });
    }
  }

  const notifications = Array.from({ length: 10000 }, (_, i) => ({
    id: `n-${i}`,
    school_id: schoolId,
    user_id: i < 50 ? principalId : students[i % students.length].id,
    title: `Notice ${i}`,
    is_read: i % 3 === 0,
    created_at: '2026-12-08T08:00:00Z'
  }));

  const moduleRecords = Array.from({ length: 5000 }, (_, i) => ({
    id: `m-${i}`,
    school_id: schoolId,
    module_key: i % 5 === 0 ? 'calendar' : 'homework',
    title: `Record ${i}`,
    status: 'active',
    class_id: classes[i % classes.length].id,
    data: { event_date: '2026-12-15', audience: 'whole_school' },
    created_at: '2026-12-08T08:00:00Z'
  }));

  const tables = {
    schools: [{ id: schoolId, name: 'Arix Mega School', school_code: 'ARX-MEGA', created_at: '2026-01-01T00:00:00Z' }],
    school_classes: classes,
    school_subjects: subjects,
    school_users: [{ id: principalId, school_id: schoolId, role: 'principal', login_id: 'PRI-1', full_name: 'Principal Mega', active: true }, ...teachers, ...students, ...parents],
    student_profiles: profiles,
    teacher_class_assignments: teacherAssignments,
    teacher_edit_permissions: [],
    parent_student_links: parentLinks,
    assessments,
    assessment_scores: scores,
    attendance,
    period_attendance: [],
    student_remarks: [],
    fee_invoices: [],
    fee_payments: [],
    library_books: [],
    library_loans: [],
    school_module_records: moduleRecords,
    user_notifications: notifications,
    audit_events: []
  };

  // Build simple hash indexes for realistic B-tree O(1)/O(log N) query performance
  const indexes = {
    school_users_by_id: new Map(tables.school_users.map(r => [r.id, r])),
    profiles_by_class: new Map(),
    scores_by_class: new Map(),
    scores_by_student: new Map(),
    attendance_by_student: new Map()
  };
  for (const p of profiles) {
    if (!indexes.profiles_by_class.has(p.class_id)) indexes.profiles_by_class.set(p.class_id, []);
    indexes.profiles_by_class.get(p.class_id).push(p);
  }
  for (const s of scores) {
    if (!indexes.scores_by_class.has(s.class_id)) indexes.scores_by_class.set(s.class_id, []);
    indexes.scores_by_class.get(s.class_id).push(s);
    if (!indexes.scores_by_student.has(s.student_id)) indexes.scores_by_student.set(s.student_id, []);
    indexes.scores_by_student.get(s.student_id).push(s);
  }
  for (const a of attendance) {
    if (!indexes.attendance_by_student.has(a.student_id)) indexes.attendance_by_student.set(a.student_id, []);
    indexes.attendance_by_student.get(a.student_id).push(a);
  }

  function matchFilters(row, filters) {
    for (const f of filters) {
      const v = row[f.col];
      if (f.op === 'eq' && v !== f.val) return false;
      if (f.op === 'neq' && v === f.val) return false;
      if (f.op === 'in' && !f.val.includes(v)) return false;
      if (f.op === 'is' && v !== f.val) return false;
      if (f.op === 'gte' && !(v >= f.val)) return false;
      if (f.op === 'lte' && !(v <= f.val)) return false;
    }
    return true;
  }

  let queryCount = 0;
  const db = {
    tables,
    getQueryCount: () => queryCount,
    from(tableName) {
      const filters = [];
      let limitVal = null;
      let wantMaybe = false;
      let wantSingle = false;
      const q = {
        select() { return q; },
        eq(col, val) { filters.push({ op: 'eq', col, val }); return q; },
        neq(col, val) { filters.push({ op: 'neq', col, val }); return q; },
        in(col, val) { filters.push({ op: 'in', col, val: val || [] }); return q; },
        is(col, val) { filters.push({ op: 'is', col, val }); return q; },
        gte(col, val) { filters.push({ op: 'gte', col, val }); return q; },
        lte(col, val) { filters.push({ op: 'lte', col, val }); return q; },
        lt(col, val) { filters.push({ op: 'lt', col, val }); return q; },
        gt(col, val) { filters.push({ op: 'gt', col, val }); return q; },
        not() { return q; },
        or() { return q; },
        ilike() { return q; },
        order() { return q; },
        limit(n) { limitVal = n; return q; },
        range(a, b) { limitVal = b - a + 1; return q; },
        maybeSingle() { wantMaybe = true; return q; },
        single() { wantSingle = true; return q; },
        then(resolve, reject) {
          queryCount += 1;
          return Promise.resolve().then(() => {
            let source = tables[tableName] || [];
            // Use index fast-paths matching Postgres B-tree indexes
            const eqClass = filters.find(f => f.op === 'eq' && f.col === 'class_id');
            const eqStudent = filters.find(f => f.op === 'eq' && f.col === 'student_id');
            const inId = filters.find(f => f.op === 'in' && f.col === 'id');
            if (tableName === 'student_profiles' && eqClass) {
              source = indexes.profiles_by_class.get(eqClass.val) || [];
            } else if (tableName === 'assessment_scores' && eqStudent) {
              source = indexes.scores_by_student.get(eqStudent.val) || [];
            } else if (tableName === 'assessment_scores' && eqClass) {
              source = indexes.scores_by_class.get(eqClass.val) || [];
            } else if (tableName === 'attendance' && eqStudent) {
              source = indexes.attendance_by_student.get(eqStudent.val) || [];
            } else if (tableName === 'school_users' && inId) {
              source = inId.val.map(id => indexes.school_users_by_id.get(id)).filter(Boolean);
            }
            let rows = source.filter(r => matchFilters(r, filters));
            if (limitVal !== null) rows = rows.slice(0, limitVal);
            if (wantSingle) return rows.length ? { data: rows[0], error: null } : { data: null, error: { code: 'PGRST116' } };
            if (wantMaybe) return { data: rows[0] || null, error: null };
            return { data: rows, error: null };
          }).then(resolve, reject);
        }
      };
      return q;
    }
  };

  return {
    db,
    schoolId,
    class0: classes[0],
    principal: { id: principalId, school_id: schoolId, role: 'principal', full_name: 'Principal Mega' },
    teacher: teachers[0],
    parent: parents[0],
    student0: students[0],
    studentIds: students.map(s => s.id)
  };
}

async function main() {
  const heapStart = process.memoryUsage().heapUsed;
  const tSeed0 = Date.now();
  const env = createIndexedLargeMockDb();
  const seedMs = Date.now() - tSeed0;

  console.log(`[bench:large-school] Seeded large school (2,500 students, 120 teachers, 80 classes, 50,000 attendance, 25,000 scores, 10,000 notifications, 5,000 module records) in ${seedMs}ms`);

  // 1. chunkedInQuery over 2,500 student IDs
  const tChunk0 = Date.now();
  let batches = 0;
  const fetchedUsers = await chunkedInQuery(
    env.studentIds,
    async (chunk) => {
      assert.ok(chunk.length <= 80, `Chunk exceeded PostgREST safe bound: ${chunk.length}`);
      batches += 1;
      const { data } = await env.db.from('school_users').select('id,full_name').in('id', chunk);
      return data || [];
    },
    { chunkSize: 80, concurrency: 4 }
  );
  const chunkMs = Date.now() - tChunk0;
  assert.strictEqual(fetchedUsers.length, 2500);
  assert.strictEqual(batches, Math.ceil(2500 / 80));
  assert.ok(chunkMs < 2000, `chunkedInQuery too slow: ${chunkMs}ms`);
  console.log(`  PASS  chunkedInQuery(2,500 IDs -> ${batches} batches of <=80): ${chunkMs}ms`);

  // 2. gradebookLoad on 60-student class with 10 assessments (600 score cells)
  const tGb0 = Date.now();
  const gb = await v2Internals.gradebookLoad(env.db, env.teacher, { classId: env.class0.id });
  const gbMs = Date.now() - tGb0;
  assert.strictEqual(gb.students.length, 60);
  assert.strictEqual(gb.assessments.length, 10);
  assert.ok(gbMs < 1500, `gradebookLoad too slow: ${gbMs}ms`);
  console.log(`  PASS  gradebookLoad(60 students x 10 assessments): ${gbMs}ms`);

  // 3. todayDashboard across Principal, Teacher, Parent
  const tDash0 = Date.now();
  const [priDash, tchDash, parDash] = await Promise.all([
    v2Internals.todayDashboard(env.db, env.principal),
    v2Internals.todayDashboard(env.db, env.teacher),
    v2Internals.todayDashboard(env.db, env.parent)
  ]);
  const dashMs = Date.now() - tDash0;
  assert.ok(priDash && tchDash && parDash);
  assert.ok(dashMs < 2500, `todayDashboard too slow: ${dashMs}ms`);
  console.log(`  PASS  todayDashboard(Principal + Teacher + Parent concurrently): ${dashMs}ms`);

  // 4. studentProfile360
  const t360 = Date.now();
  const p360 = await v2Internals.studentProfile360(env.db, env.principal, { studentId: env.student0.id });
  const p360Ms = Date.now() - t360;
  assert.strictEqual(p360.results.length, 10);
  assert.ok(p360Ms < 1000, `studentProfile360 too slow: ${p360Ms}ms`);
  console.log(`  PASS  studentProfile360(20 attendance + 10 exams): ${p360Ms}ms`);

  // 5. Attendance bit-packing archival benchmark (10,000 rows)
  const sampleAtt = env.db.tables.attendance.slice(0, 10000);
  const rawAttBytes = Buffer.byteLength(JSON.stringify(sampleAtt));
  const tPack0 = Date.now();
  const packed = packAttendanceMonth(env.schoolId, '2026-11', sampleAtt);
  const unpacked = unpackAttendanceMonth(packed);
  const packMs = Date.now() - tPack0;
  const packedBytes = Buffer.byteLength(JSON.stringify(packed));
  const attReduction = ((1 - packedBytes / rawAttBytes) * 100).toFixed(1);
  assert.strictEqual(unpacked.length, 10000);
  assert.ok(Number(attReduction) > 90, `Attendance compression below 90%: ${attReduction}%`);
  console.log(`  PASS  Attendance bit-pack archival(10,000 rows): ${packMs}ms, ${attReduction}% size reduction`);

  // 6. Audit Brotli archival benchmark (2,000 audit events)
  const auditRows = Array.from({ length: 2000 }, (_, i) => ({
    id: crypto.randomUUID(),
    school_id: env.schoolId,
    actor_user_id: env.principal.id,
    action: i % 2 === 0 ? 'attendance_save' : 'gradebook_save',
    entity_type: 'class',
    entity_id: env.class0.id,
    metadata: { count: 60, section: 'A' },
    created_at: '2026-12-08T10:00:00Z'
  }));
  const rawAuditBytes = Buffer.byteLength(JSON.stringify(auditRows));
  const tAud0 = Date.now();
  const auditArchive = packAuditBatch('2026-12', auditRows);
  const unpackedAudits = unpackAuditBatch(auditArchive);
  assert.strictEqual(unpackedAudits.length, auditRows.length);
  const audMs = Date.now() - tAud0;
  const audBytes = Buffer.byteLength(JSON.stringify(auditArchive));
  const audReduction = ((1 - audBytes / rawAuditBytes) * 100).toFixed(1);
  assert.ok(Number(audReduction) > 85, `Audit compression below 85%: ${audReduction}%`);
  console.log(`  PASS  Audit Brotli archival(2,000 events): ${audMs}ms, ${audReduction}% size reduction`);

  // 7. Singleflight LruTtlCache burst (1,000 concurrent callers -> 1 DB hit)
  const cache = new LruTtlCache({ maxEntries: 500, defaultTtlMs: 5000 });
  let hits = 0;
  const tSf0 = Date.now();
  await Promise.all(Array.from({ length: 1000 }, () => cache.getOrLoad('hot:school', 5000, async () => {
    hits += 1;
    return { ok: true };
  })));
  const sfMs = Date.now() - tSf0;
  assert.strictEqual(hits, 1);
  console.log(`  PASS  Singleflight burst(1,000 concurrent callers -> 1 DB hit): ${sfMs}ms`);

  const heapDeltaMb = ((process.memoryUsage().heapUsed - heapStart) / (1024 * 1024)).toFixed(1);
  console.log(`[bench:large-school] PASS  All large-school benchmarks within budget (queries=${env.db.getQueryCount()}, heapDelta=${heapDeltaMb}MB).`);
}

if (require.main === module) {
  main().catch(err => {
    console.error('[bench:large-school] FAILED:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}
