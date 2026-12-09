# ArixSchool 2.3 — Commercial-Release Hardened School Management Platform

Role-scoped school management, attendance, assessments, official report cards, and learning analytics platform designed for multi-instance Vercel serverless deployment with Supabase and Upstash Redis.

## Key Capabilities

- **Role-Scoped Workspaces**: Dedicated desktop and mobile portals for Principals (`/principal.html`, `/mprincipal.html`), Teachers (`/teacher.html`, `/mteacher.html`), Students (`/student.html`, `/mstudent.html`), Parents (`/parent.html`), and School Operations (`/enterprise.html`, `/fees.html`, `/librarian.html`, `/timetable.html`, `/academics.html`, `/documents.html`, `/communications.html`, `/transport.html`, `/staff.html`, `/admissions.html`).
- **Official Report Card Studio**: Generate formal, print-ready A4 institutional transcripts for an **entire class** or a **single student** (plus self-service transcripts for students and linked parents), with result filtering (**Exams & Tests**, **Exams Only**, **Tests Only**), server-signed HMAC verification codes (`ARX-VER-XXXX-XXXX-XXXX`) and deterministic 2D verification matrix SVGs, curved-text official school seal, inline SVG subject performance chart (Student vs. Class Average), 10-point CGPA, class median/average/highest benchmarks, co-scholastic & learning-habit indicators, optional parent acknowledgement tear-off slip, single-student batch print filter, standalone HTML archive download, and one-click Class Result Broadsheet CSV export.
- **Connected School Productivity**: Live attendance tally bar during roll-call (`Present / Absent / Late / Excused`), keyboard-navigable `Ctrl+K` Quick Jump across all modules, role-scoped real-time notifications across all 10 school roles, and one-click Sign Out All Devices session revocation across all serverless instances.
- **Security, Observability & Failsafe Hardening**: Strict CSP (`script-src 'self'; script-src-attr 'none'`), API-level `default-src 'none'` CSP, `HttpOnly`/`SameSite=Lax`/`Secure`/`Priority=High` session cookies, `scrypt` password hashing with server pepper, `Origin: null` and cross-site CSRF blocking, `Content-Length` pre-check and deep-payload node-budget DoS guards, Unicode bidirectional spoofing neutralization, strict PostgREST search-token sanitization, Upstash Redis distributed rate limiting with deliberate tiered degraded policies, secret-scrubbing audit logs & error monitoring (`lib/monitoring.js`), `/api/health` readiness/telemetry endpoint, CSV formula-injection protection, and exponential-backoff read retries.

## Required Environment Variables

- `SUPABASE_URL` — Supabase project URL
- `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`) — Supabase service key
- `SESSION_SECRET` — Random secret (32+ characters)
- `PASSWORD_PEPPER` — Random pepper (32+ characters)
- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` — Distributed rate limiting & cross-instance revocation (required in production)
- `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME` — Email verification & OTP delivery
- `CRON_SECRET` — Secret bearer token used by Vercel Cron (`vercel.json` -> `/api/cron?job=smart_reminders` and `storage_compact`)
- `MONITORING_SECRET` — Optional bearer token for authenticated `/api/health?deep=1` telemetry (falls back to `CRON_SECRET`)
- `ALERT_WEBHOOK_URL` — Optional webhook URL (Slack/Discord/PagerDuty/custom) for cooldown-deduplicated 5xx and degraded-state alerts
- `SENTRY_DSN` — Optional Sentry DSN for zero-dependency envelope error reporting
- `GROQ_KEY` — Optional AI remark generation
- `APP_ORIGIN` — Optional explicit origin override (e.g. `https://app.yourdomain.com`)
- `SESSION_CACHE_TTL_MS` — Optional session cache TTL override in ms (default `3000`, clamped `0..5000`)
- `AUTH_LOGIN_FAIL_CLOSED` — Optional (`1` to fail closed on password login during Redis outage instead of 25% tightened local-degraded cap)

## Database Migrations

Apply in order in your Supabase SQL Editor:
1. `supabase/migrations/20261209_production_hardening.sql` — Revokes `CREATE ON SCHEMA public` from `PUBLIC`/`anon`/`authenticated`, creates atomic RPCs (`next_certificate_number`, `enroll_applicant_atomic`, `rollover_execute_atomic`, `inventory_adjust_stock_atomic`, `import_parents_atomic`) with strictly trusted `SET search_path = pg_catalog, pg_temp` (no `public` in `search_path`), `assessment_scores.is_published`, `school_sequences` with RLS, and explicit `REVOKE ALL FROM PUBLIC, anon, authenticated` / `GRANT EXECUTE TO service_role`.
2. `supabase/migrations/20261209_high_concurrency_scale.sql` — Idempotent composite B-tree and partial indexes for O(log N) hot-path queries.
3. `supabase/migrations/20261209_security_definer_lockdown.sql` — Idempotent lockdown migration that:
   - Revokes `CREATE ON SCHEMA public` from `PUBLIC`, `anon`, and `authenticated`.
   - Applies **global** (`defaclnamespace = 0`) AND schema-scoped `ALTER DEFAULT PRIVILEGES FOR ROLE <role> REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` (plus `anon`/`authenticated`) for every relevant function-creating role.
   - Dynamically locks down **all** non-extension `SECURITY DEFINER` functions in `public` (not limited to a static RPC list) with `SET search_path = pg_catalog, pg_temp`.
   - Installs `public.arix_auto_lockdown_security_definer()` + `trg_arix_auto_lockdown_security_definer` (`ddl_command_end` with recursion guard), explicitly revokes privileges on the event-trigger function itself, and runs a final post-creation lockdown sweep.
   - Provides `public.arix_audit_database_security()` (`service_role` only) to verify actual effective PostgreSQL catalog privileges (`pg_proc`, `has_function_privilege`, `pg_default_acl`, `has_schema_privilege`, RLS).

## v2.3.0 Commercial-Release Reliability & Hardening Upgrades

1. **Deterministic CI & `package-lock.json`**: Ships a committed `package-lock.json` verified with `npm ci` alongside `.github/workflows/release-verification.yml`.
2. **Complete Database Privilege & Effective-ACL Hardening**: Removes `public` from all `SECURITY DEFINER` `search_path` settings, revokes `CREATE ON SCHEMA public`, revokes global default function `EXECUTE` privileges per role, dynamically hardens every `SECURITY DEFINER` function (existing and future via event trigger), explicitly locks down the event-trigger function, and verifies live effective PostgreSQL catalog ACLs via `npm run audit:db -- --live`.
3. **Structured Error Monitoring, Alerting & `/api/health`**: Zero-dependency `lib/monitoring.js` scrubs secrets/PII, tracks rolling 5xx/429/degraded/latency metrics, dispatches cooldown-deduplicated alerts (`ALERT_WEBHOOK_URL` / `SENTRY_DSN`), and exposes `/api/health` (minimal public status + authenticated `?deep=1` diagnostics).
4. **Staged Multi-Instance Load Tests (`100, 250, 500, 1000` concurrency tiers)**: `npm run loadtest` supports staged concurrency tiers (`--tiers=100,250,500,1000` or `LOADTEST_TIERS`), measuring `p50`/`p95`/`p99` latency, throughput, 5xx error rate, `429` + `Retry-After` rate-limit behaviour, optional `/api/health?deep=1` snapshots, and JSON report export.
5. **Automated DR Backup Drill, E2E Suite & Large-School Benchmarks**:
   - `npm run drill:backup` verifies export, SHA-256 checksum, tamper rejection, disaster wipe, dry-run, full restore, RTO, and 100% row parity (supports `--live` against staging).
   - `npm run test:e2e` verifies all HTML portals, static assets, security headers, CSRF blocking, auth/revocation lifecycle, `/api/health`, and optional Playwright headless Chromium (`E2E_BROWSER=1`).
   - `npm run bench:large-school` benchmarks 2,500 students, 120 teachers, 80 classes, 50,000 attendance rows, 25,000 scores, 10,000 notifications, and 5,000 module records.

## Verification Commands

```bash
# 1. Clean deterministic install (CI standard)
npm ci

# 2. Run the complete offline release verification gate
npm run verify:release

# 3. Verify live staging unauthorized RPC denial + effective PostgreSQL catalog ACLs
SUPABASE_URL=https://your-staging.supabase.co \
SUPABASE_ANON_KEY=your-anon-key \
SUPABASE_AUTHENTICATED_JWT=optional-user-jwt \
SUPABASE_SECRET_KEY=your-service-role-key \
npm run audit:db -- --live

# 4. Run staged multi-instance load test (100, 250, 500, 1000 concurrent users)
LOADTEST_BASE_URL=https://staging.yourdomain.com \
LOADTEST_CREDENTIALS_JSON='[{"identifier":"TCH-001","password":"..."}]' \
LOADTEST_TIERS=100,250,500,1000 \
LOADTEST_REQUESTS=1000 \
SLO_P95_MS=1500 \
SLO_P99_MS=3000 \
LOADTEST_REPORT_PATH=staging-loadtest-report.json \
npm run loadtest
```
