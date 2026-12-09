#!/usr/bin/env node
'use strict';

/**
 * ArixSchool 2.3 — Complete Database Security Audit (Static SQL + Live Effective Catalog)
 *
 * Modes:
 *  - Default (`npm run audit:db`): Audits all SQL migrations in `supabase/migrations/`
 *    for strict database security invariants:
 *      1. Zero `public` in any `SECURITY DEFINER` function `search_path`
 *      2. Every `SECURITY DEFINER` function locks `SET search_path = pg_catalog, pg_temp`
 *      3. `REVOKE CREATE ON SCHEMA public FROM PUBLIC` (plus `anon`, `authenticated`)
 *      4. Global `ALTER DEFAULT PRIVILEGES FOR ROLE ... REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`
 *         (not only schema-scoped `IN SCHEMA public`)
 *      5. Dynamic all-SECURITY-DEFINER lockdown (`p.prosecdef = TRUE` without static whitelist restriction)
 *      6. Event-trigger function `arix_auto_lockdown_security_definer()` explicitly locked down
 *         + recursion guard + final post-creation lockdown sweep
 *      7. `public.school_sequences` RLS enabled and locked down
 *      8. Live effective-privilege catalog audit RPC `public.arix_audit_database_security()` defined
 *  - Live mode (`npm run audit:db -- --live`): Also connects to staging/live Supabase
 *    (`SUPABASE_URL`, `SUPABASE_SECRET_KEY`/`SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`)
 *    and verifies ACTUAL effective PostgreSQL catalog privileges and unauthorized role denial.
 */

const fs = require('node:fs');
const path = require('node:path');
const { probeRole, runLiveCatalogAudit } = require('./verify-rpc-security');

function auditMigrationsStatic(migrationsDir) {
  const issues = [];
  const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
  if (!files.length) {
    return { ok: false, files: [], issues: ['No SQL migration files found in supabase/migrations/'] };
  }

  let combinedSql = '';
  for (const file of files) {
    const content = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    combinedSql += `\n-- FILE: ${file}\n${content}\n`;

    // Check every CREATE OR REPLACE FUNCTION ... SECURITY DEFINER block in every migration
    const fnBlocks = content.split(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+/i).slice(1);
    for (const block of fnBlocks) {
      const header = block.slice(0, 1200);
      const nameMatch = header.match(/^([a-zA-Z0-9_."]+)/);
      const fnName = nameMatch ? nameMatch[1] : '<unknown>';
      if (/SECURITY\s+DEFINER/i.test(header)) {
        if (!/SET\s+search_path\s*=\s*pg_catalog\s*,\s*pg_temp/i.test(header)) {
          issues.push(`${file}: SECURITY DEFINER function ${fnName} must set strictly trusted search_path = pg_catalog, pg_temp`);
        }
        if (/SET\s+search_path\s*=\s*[^\n;]*\bpublic\b/i.test(header)) {
          issues.push(`${file}: SECURITY DEFINER function ${fnName} must NOT include 'public' in search_path`);
        }
      }
    }

    // Never grant EXECUTE to PUBLIC, anon, or authenticated
    if (/GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+[^;\n]*\bTO\s+(PUBLIC|anon|authenticated)\b/i.test(content)) {
      issues.push(`${file}: Must never GRANT EXECUTE ON FUNCTION to PUBLIC, anon, or authenticated`);
    }
  }

  // Global security guarantees across migration set
  if (!/REVOKE\s+CREATE\s+ON\s+SCHEMA\s+public\s+FROM\s+PUBLIC/i.test(combinedSql)) {
    issues.push('Missing REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  }
  if (!/ALTER\s+DEFAULT\s+PRIVILEGES\s+FOR\s+ROLE\s+%I\s+REVOKE\s+EXECUTE\s+ON\s+FUNCTIONS\s+FROM\s+PUBLIC/i.test(combinedSql)) {
    issues.push('Missing global ALTER DEFAULT PRIVILEGES FOR ROLE ... REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC (without IN SCHEMA)');
  }
  if (!/p\.prosecdef\s*=\s*TRUE/i.test(combinedSql)) {
    issues.push('Missing dynamic p.prosecdef = TRUE discovery for all SECURITY DEFINER functions');
  }
  if (/AND\s+\(p\.prosecdef\s*=\s*TRUE\s+OR\s+p\.proname\s*=\s*ANY\([^)]+\)\)\s+AND\s+p\.proname\s*=\s*ANY\(/i.test(combinedSql)) {
    issues.push('Dynamic SECURITY DEFINER lockdown is still restricted by a redundant static whitelist AND clause');
  }
  if (!/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.arix_auto_lockdown_security_definer\(\)/i.test(combinedSql)) {
    issues.push('Missing event-trigger handler public.arix_auto_lockdown_security_definer()');
  }
  if (!/REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.arix_auto_lockdown_security_definer\(\)\s+FROM\s+PUBLIC/i.test(combinedSql)) {
    issues.push('Event-trigger function public.arix_auto_lockdown_security_definer() is not explicitly revoked from PUBLIC');
  }
  if (!/CREATE\s+EVENT\s+TRIGGER\s+trg_arix_auto_lockdown_security_definer/i.test(combinedSql)) {
    issues.push('Missing DDL event trigger trg_arix_auto_lockdown_security_definer');
  }
  if (!/arix\.lockdown_running/i.test(combinedSql)) {
    issues.push('Missing recursion guard (arix.lockdown_running) in event-trigger lockdown function');
  }
  if (!/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.arix_audit_database_security\(\)/i.test(combinedSql)) {
    issues.push('Missing live effective-privilege catalog audit RPC public.arix_audit_database_security()');
  }
  if (!/pg_catalog\.pg_default_acl/i.test(combinedSql)) {
    issues.push('Live catalog audit RPC must inspect pg_catalog.pg_default_acl for global default ACLs');
  }

  // Verify final post-creation lockdown sweep occurs AFTER creating arix_auto_lockdown_security_definer and arix_audit_database_security
  const lockFile = path.join(migrationsDir, '20261209_security_definer_lockdown.sql');
  if (fs.existsSync(lockFile)) {
    const lockSql = fs.readFileSync(lockFile, 'utf8');
    const idxEventFn = lockSql.indexOf('CREATE OR REPLACE FUNCTION public.arix_auto_lockdown_security_definer');
    const idxAuditFn = lockSql.indexOf('CREATE OR REPLACE FUNCTION public.arix_audit_database_security');
    const idxFinalSweep = lockSql.lastIndexOf('SELECT public.arix_lockdown_security_definer_functions();');
    if (idxFinalSweep < 0 || idxFinalSweep < idxEventFn || idxFinalSweep < idxAuditFn) {
      issues.push('Final post-creation lockdown call SELECT public.arix_lockdown_security_definer_functions() must execute AFTER creating event-trigger and audit functions');
    }
  } else {
    issues.push('Missing 20261209_security_definer_lockdown.sql');
  }

  return { ok: issues.length === 0, files, issues };
}

async function main() {
  const migrationsDir = path.join(__dirname, '..', 'supabase', 'migrations');
  const liveMode = process.argv.includes('--live');

  console.log('[audit-db-security] Running static SQL security audit...');
  const staticRes = auditMigrationsStatic(migrationsDir);
  if (!staticRes.ok) {
    console.error(`[audit-db-security] STATIC AUDIT FAILED (${staticRes.issues.length} issue(s)):`);
    for (const issue of staticRes.issues) console.error(`  - ${issue}`);
    process.exit(1);
  }
  console.log(`[audit-db-security] PASS  Static SQL audit verified ${staticRes.files.length} migration file(s) with 0 issues.`);

  if (liveMode) {
    const baseUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/$/, '');
    const anonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
    const authJwt = String(process.env.SUPABASE_AUTHENTICATED_JWT || '').trim();
    const serviceKey = String(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

    if (!baseUrl || !serviceKey || !anonKey) {
      console.error('[audit-db-security] --live mode requires SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY).');
      process.exit(2);
    }

    let liveFailures = 0;
    const catalogAudit = await runLiveCatalogAudit(baseUrl, serviceKey);
    if (!catalogAudit.ok) liveFailures += (catalogAudit.issues && catalogAudit.issues.length) || 1;

    liveFailures += await probeRole(baseUrl, anonKey, anonKey, 'anon', { includeLegacy: true });
    if (authJwt) {
      liveFailures += await probeRole(baseUrl, anonKey, authJwt, 'authenticated', { includeLegacy: true });
    }

    if (liveFailures > 0) {
      console.error(`[audit-db-security] LIVE AUDIT FAILED (${liveFailures} failure(s)).`);
      process.exit(1);
    }
    console.log('[audit-db-security] PASS  Live effective-privilege catalog audit & unauthorized RPC probes passed.');
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('[audit-db-security] Fatal error:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

module.exports = { auditMigrationsStatic };
