#!/usr/bin/env node
'use strict';

/**
 * ArixSchool 2.3 — Automated Live RPC Permission & Catalog Security Verification
 *
 * 1. Tests direct PostgREST access against a live/staging Supabase instance using
 *    unauthorized roles (`anon`, and optionally an `authenticated` user JWT) to
 *    prove that ALL SECURITY DEFINER RPCs and internal tables reject unauthorized
 *    callers with HTTP 401/403 / PostgreSQL 42501 (`permission denied`).
 * 2. When `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`) is also provided,
 *    invokes `rpc/arix_audit_database_security` as `service_role` to verify ACTUAL
 *    effective PostgreSQL catalog ACLs (`pg_proc`, `has_function_privilege`,
 *    `pg_default_acl` global default ACLs, `has_schema_privilege`, and RLS).
 *
 * Usage:
 *   SUPABASE_URL=https://xxx.supabase.co \
 *   SUPABASE_ANON_KEY=eyJ... \
 *   [SUPABASE_AUTHENTICATED_JWT=eyJ...] \
 *   [SUPABASE_SECRET_KEY=eyJ...] \
 *   node scripts/verify-rpc-security.js
 */

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

const RPC_PROBES = [
  {
    name: 'next_certificate_number',
    required: true,
    payload: { p_school_id: ZERO_UUID, p_year: 2026 }
  },
  {
    name: 'enroll_applicant_atomic',
    required: true,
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
    required: true,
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
    required: true,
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
    required: true,
    payload: {
      p_school_id: ZERO_UUID,
      p_parents: []
    }
  },
  {
    name: 'arix_lockdown_security_definer_functions',
    required: true,
    payload: {}
  },
  {
    name: 'arix_audit_database_security',
    required: true,
    payload: {}
  },
  {
    name: 'arix_auto_lockdown_security_definer',
    required: false,
    payload: {}
  }
];

const OPTIONAL_LEGACY_RPCS = [
  'complete_principal_registration',
  'complete_principal_password_reset',
  'consume_school_email_login_code',
  'create_student_account',
  'bulk_create_student_accounts',
  'rotate_student_credentials_batch',
  'archive_student_class',
  'principal_update_student',
  'create_school_account_with_links',
  'confirm_school_fee_payment',
  'issue_school_library_book',
  'return_school_library_book',
  'restore_school_backup_tx'
];

async function probeRole(baseUrl, apiKey, bearerToken, roleLabel, options = {}) {
  const includeLegacy = Boolean(options.includeLegacy);
  let failures = 0;
  console.log(`\n[verify-rpc-security] Probing as role="${roleLabel}" against ${baseUrl}`);

  const probes = includeLegacy
    ? [
        ...RPC_PROBES,
        ...OPTIONAL_LEGACY_RPCS.map(name => ({ name, required: false, payload: {} }))
      ]
    : RPC_PROBES;

  for (const probe of probes) {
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
    const strictDenied = res.status === 401 || res.status === 403 || pgCode === '42501';
    const notExposed = res.status === 404 || pgCode === 'PGRST202';
    const passed = probe.required ? strictDenied : (strictDenied || notExposed);

    if (passed) {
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

async function runLiveCatalogAudit(baseUrl, serviceRoleKey) {
  console.log(`\n[verify-rpc-security] Running live PostgreSQL catalog audit via rpc/arix_audit_database_security...`);
  const res = await fetch(`${baseUrl}/rest/v1/rpc/arix_audit_database_security`, {
    method: 'POST',
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json'
    },
    body: '{}',
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  if (!res.ok || !body || typeof body !== 'object') {
    console.error(`  FAIL  rpc/arix_audit_database_security failed: HTTP ${res.status}: ${text.slice(0, 300)}`);
    return { ok: false, issues: [`HTTP ${res.status}`] };
  }
  if (!body.ok) {
    console.error(`  FAIL  Live PostgreSQL catalog audit reported ${(body.issues || []).length} issue(s):`);
    for (const issue of (body.issues || [])) {
      console.error(`        - ${issue}`);
    }
    return body;
  }
  console.log('  PASS  Live PostgreSQL catalog audit passed (schema CREATE, all SECURITY DEFINER functions, event-trigger function, global default ACLs, and school_sequences RLS verified).');
  return body;
}

async function main() {
  const baseUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/$/, '');
  const anonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
  const authJwt = String(process.env.SUPABASE_AUTHENTICATED_JWT || '').trim();
  const serviceKey = String(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!baseUrl || !anonKey) {
    console.error('Usage: SUPABASE_URL=https://... SUPABASE_ANON_KEY=... [SUPABASE_AUTHENTICATED_JWT=...] [SUPABASE_SECRET_KEY=...] node scripts/verify-rpc-security.js');
    process.exit(2);
  }

  let totalFailures = 0;
  totalFailures += await probeRole(baseUrl, anonKey, anonKey, 'anon', { includeLegacy: true });
  if (authJwt) {
    totalFailures += await probeRole(baseUrl, anonKey, authJwt, 'authenticated', { includeLegacy: true });
  } else {
    console.log('\n[verify-rpc-security] Note: Set SUPABASE_AUTHENTICATED_JWT to also verify an authenticated user JWT.');
  }

  if (serviceKey) {
    const auditResult = await runLiveCatalogAudit(baseUrl, serviceKey);
    if (!auditResult.ok) totalFailures += (auditResult.issues && auditResult.issues.length) || 1;
  } else {
    console.log('[verify-rpc-security] Note: Set SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) to also verify live PostgreSQL catalog default ACLs.');
  }

  if (totalFailures > 0) {
    console.error(`\nFAILED: ${totalFailures} RPC/table/catalog security check(s) failed!`);
    process.exit(1);
  }
  console.log('\nPASS: All SECURITY DEFINER RPCs, school_sequences, and effective privileges passed verification.');
}

if (require.main === module) {
  main().catch(err => {
    console.error('[verify-rpc-security] Fatal error:', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = { RPC_PROBES, OPTIONAL_LEGACY_RPCS, probeRole, runLiveCatalogAudit };
