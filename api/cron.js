'use strict';

/**
 * Scheduled automation endpoint for Vercel Cron (`vercel.json` -> `crons`).
 * Executes idempotent Smart Reminders and Storage Compaction across all schools
 * with bounded concurrency and an explicit wall-clock deadline so large multi-school
 * deployments never time out mid-run.
 *
 * Authentication: requires `Authorization: Bearer <CRON_SECRET>` matching `process.env.CRON_SECRET`
 * using constant-time comparison. Fails closed if `CRON_SECRET` is not configured.
 */

const crypto = require('node:crypto');
const { getClient, assertSecrets, json, sendError, fail } = require('../lib/security');
const { mapWithConcurrency } = require('../lib/scale-engine');
const { runSmartRemindersForSchool } = require('../lib/reminders');
const { runStorageOptimizationForSchool } = require('../lib/storage-optimizer');

const CRON_TOTAL_BUDGET_MS = 45000;
const CRON_SCHOOL_CONCURRENCY = 3;

function constantTimeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function assertCronAuthorized(req) {
  const secret = String(process.env.CRON_SECRET || '').trim();
  if (secret.length < 16) {
    fail(503, 'Scheduled automation is not configured (CRON_SECRET missing).');
  }
  const authHeader = String(req.headers?.authorization || '').trim();
  const expected = `Bearer ${secret}`;
  if (!constantTimeEqual(authHeader, expected)) {
    fail(401, 'Unauthorized cron invocation.');
  }
}

async function sweepExpiredAuthTables(db) {
  const nowIso = new Date().toISOString();
  const dayAgoIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  await Promise.allSettled([
    db.from('login_sessions').delete().lt('expires_at', nowIso),
    db.from('auth_challenges').delete().lt('expires_at', nowIso),
    db.from('school_access_challenges').delete().lt('expires_at', dayAgoIso)
  ]);
}

async function handle(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    fail(405, 'Method not allowed.');
  }
  assertCronAuthorized(req);
  assertSecrets();

  const url = new URL(req.url || '/api/cron', 'https://localhost');
  const job = url.searchParams.get('job') || 'smart_reminders';
  if (job !== 'smart_reminders' && job !== 'storage_compact') {
    fail(400, `Unsupported scheduled job: ${job}`);
  }

  const db = getClient();
  const { data: schools, error } = await db
    .from('schools')
    .select('id,name')
    .order('created_at', { ascending: true })
    .limit(1000);
  if (error) {
    console.error('[ArixSchool Cron] Failed to list schools:', error.code || error.message);
    throw new Error('Failed to load schools for scheduled reminders.');
  }

  if (job === 'storage_compact') {
    await sweepExpiredAuthTables(db).catch(() => {});
  }

  const startedAt = Date.now();
  const schoolList = schools || [];
  let totalSent = 0;
  let totalSkipped = 0;
  let totalFailed = 0;

  const rawResults = await mapWithConcurrency(
    schoolList,
    async (school) => {
      const remainingMs = Math.max(2000, CRON_TOTAL_BUDGET_MS - (Date.now() - startedAt));
      try {
        if (job === 'storage_compact') {
          const comp = await runStorageOptimizationForSchool(db, school.id, {
            maxDurationMs: Math.min(20000, remainingMs)
          });
          return { schoolId: school.id, ok: comp.ok, compaction: comp };
        }
        const r = await runSmartRemindersForSchool(db, school.id, null);
        totalSent += r.sentCount;
        totalSkipped += r.skippedByPreference;
        totalFailed += r.failedCount;
        const comp = remainingMs > 8000
          ? await runStorageOptimizationForSchool(db, school.id, { moduleBatchLimit: 100, maxDurationMs: Math.min(6000, remainingMs - 2000) }).catch(() => null)
          : null;
        return {
          schoolId: school.id,
          ok: r.ok,
          sentCount: r.sentCount,
          skippedByPreference: r.skippedByPreference,
          failedCount: r.failedCount,
          compacted: Boolean(comp?.ok)
        };
      } catch (err) {
        totalFailed += 1;
        console.error(`[ArixSchool Cron] School ${school.id} failed:`, err && err.message ? err.message : 'error');
        return {
          schoolId: school.id,
          ok: false,
          error: job === 'storage_compact' ? 'Storage compaction failed for school.' : 'Reminder run failed for school.'
        };
      }
    },
    { concurrency: CRON_SCHOOL_CONCURRENCY, deadlineMs: CRON_TOTAL_BUDGET_MS }
  );

  const results = rawResults.filter(Boolean);
  const budgetReached = results.length < schoolList.length;

  return json(res, 200, {
    ok: totalFailed === 0,
    job,
    ranAt: new Date().toISOString(),
    schoolsProcessed: results.length,
    totalSchools: schoolList.length,
    budgetReached,
    totalSent,
    totalSkippedByPreference: totalSkipped,
    totalFailed,
    results
  });
}

module.exports = async function cronHandler(req, res) {
  try {
    return await handle(req, res);
  } catch (error) {
    return sendError(res, error);
  }
};
module.exports.handle = handle;
module.exports.assertCronAuthorized = assertCronAuthorized;
