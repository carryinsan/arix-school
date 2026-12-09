#!/usr/bin/env node
'use strict';

/**
 * ArixSchool 2.2 — Direct Unauthorized RPC & Table Access Verification Script
 *
 * Tests direct PostgREST access against a live/staging Supabase instance using
 * unauthorized roles (`anon`, and optionally an `authenticated` user JWT) to
 * prove that all SECURITY DEFINER RPCs and internal tables reject unauthorized
 * callers with HTTP 401/403 / PostgreSQL 42501 (`permission denied`).
 *
 * Usage:
 *   SUPABASE_URL=https://xxx.supabase.co \
 *   SUPABASE_ANON_KEY=eyJ... \
 *   [SUPABASE_AUTHENTICATED_JWT=eyJ...] \
 *   node scripts/verify-rpc-security.js
 */

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

const RPC_PROBES = [
  {
    name: 'next_certificate_number',
    payload: { p_school_id: ZERO_UUID, p_year: 2026 }
  },
  {
    name: 'enroll_applicant_atomic',
    payload: {
      p_school_id: ZERO_UUID,
      p_actor_id: ZERO_UUID,
      p_admission_id: ZERO_UUID,
      p_expected_version: 1,
      p_class_id: ZERO_UUID,
      p_roll_no: '1',
      p_student_login_id: 'PROBE-1',
      p_student_full_name: 'Probe Student',
      p_student_salt: '00',
      p_student_hash: '00',
      p_student_mobile: null,
      p_create_parent: false,
      p_parent_login_id: null,
      p_parent_full_name: null,
      p_parent_email: null,
      p_parent_salt: null,
      p_parent_hash: null
    }
  },
  {
    name: 'rollover_execute_atomic',
    payload: {
      p_school_id: ZERO_UUID,
      p_actor_id: ZERO_UUID,
      p_from_class_id: ZERO_UUID,
      p_to_class_id: ZERO_UUID,
      p_mode: 'promote',
      p_student_ids: [ZERO_UUID],
      p_graduation_year: '2026',
      p_next_academic_year: '2026-27',
      p_copy_timetable: false
    }
  },
  {
    name: 'inventory_adjust_stock_atomic',
    payload: {
      p_school_id: ZERO_UUID,
      p_actor_id: ZERO_UUID,
      p_actor_name: 'Probe',
      p_item_id: ZERO_UUID,
      p_expected_version: 1,
      p_movement_type: 'issue',
      p_delta: -1,
      p_counterparty: '',
      p_notes: ''
    }
  },
  {
    name: 'import_parents_atomic',
    payload: {
      p_school_id: ZERO_UUID,
      p_parents: []
    }
  }
];

async function probeRole(baseUrl, apiKey, bearerToken, roleLabel) {
  let failures = 0;
  console.log(`\n[verify-rpc-security] Probing as role="${roleLabel}" against ${baseUrl}`);

  for (const probe of RPC_PROBES) {
    const res = await fetch(`${baseUrl}/rest/v1/rpc/${probe.name}`, {
      method: 'POST',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(probe.payload),
      signal: AbortSignal.timeout(10000)
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    const pgCode = body && body.code;
    const denied = res.status === 401 || res.status === 403 || pgCode === '42501';
    if (denied) {
      console.log(`  PASS  rpc/${probe.name} -> HTTP ${res.status}${pgCode ? ` (PG ${pgCode})` : ''}`);
    } else {
      failures += 1;
      console.error(`  FAIL  rpc/${probe.name} was NOT denied! HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
  }

  // Also verify direct table access to school_sequences is denied
  const seqRes = await fetch(`${baseUrl}/rest/v1/school_sequences?select=*&limit=1`, {
    method: 'GET',
    headers: {
      apikey: apiKey,
      Authorization: `Bearer ${bearerToken}`
    },
    signal: AbortSignal.timeout(10000)
  });
  const seqText = await seqRes.text();
  let seqBody = null;
  try { seqBody = JSON.parse(seqText); } catch {}
  const seqDenied = seqRes.status === 401 || seqRes.status === 403 || (seqBody && seqBody.code === '42501');
  if (seqDenied) {
    console.log(`  PASS  table/school_sequences -> HTTP ${seqRes.status}${seqBody && seqBody.code ? ` (PG ${seqBody.code})` : ''}`);
  } else {
    failures += 1;
    console.error(`  FAIL  table/school_sequences was NOT denied! HTTP ${seqRes.status}: ${seqText.slice(0, 200)}`);
  }

  return failures;
}

async function main() {
  const baseUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/$/, '');
  const anonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
  const authJwt = String(process.env.SUPABASE_AUTHENTICATED_JWT || '').trim();

  if (!baseUrl || !anonKey) {
    console.error('Usage: SUPABASE_URL=https://... SUPABASE_ANON_KEY=... [SUPABASE_AUTHENTICATED_JWT=...] node scripts/verify-rpc-security.js');
    process.exit(2);
  }

  let totalFailures = 0;
  totalFailures += await probeRole(baseUrl, anonKey, anonKey, 'anon');
  if (authJwt) {
    totalFailures += await probeRole(baseUrl, anonKey, authJwt, 'authenticated');
  } else {
    console.log('\n[verify-rpc-security] Note: Set SUPABASE_AUTHENTICATED_JWT to also verify an authenticated user JWT.');
  }

  if (totalFailures > 0) {
    console.error(`\nFAILED: ${totalFailures} unauthorized RPC/table access check(s) were NOT denied!`);
    process.exit(1);
  }
  console.log('\nPASS: All SECURITY DEFINER RPCs and school_sequences rejected unauthorized roles.');
}

if (require.main === module) {
  main().catch(err => {
    console.error('[verify-rpc-security] Fatal error:', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = { RPC_PROBES, probeRole };
