# ArixSchool 2.2 — Production-Hardened School Management Platform

Role-scoped school management, attendance, assessments, official report cards, and learning analytics platform designed for multi-instance Vercel serverless deployment with Supabase and Upstash Redis.

## Key Capabilities

- **Role-Scoped Workspaces**: Dedicated desktop and mobile portals for Principals (`/principal.html`, `/mprincipal.html`), Teachers (`/teacher.html`, `/mteacher.html`), Students (`/student.html`, `/mstudent.html`), Parents (`/parent.html`), and School Operations (`/enterprise.html`, `/fees.html`, `/librarian.html`, `/timetable.html`, `/academics.html`, `/documents.html`, `/communications.html`, `/transport.html`, `/staff.html`, `/admissions.html`).
- **Official Report Card Studio**: Generate formal, print-ready A4 institutional transcripts for an **entire class** or a **single student** (plus self-service transcripts for students and linked parents), with result filtering (**Exams & Tests**, **Exams Only**, **Tests Only**), server-signed HMAC verification codes (`ARX-VER-XXXX-XXXX-XXXX`) and deterministic 2D verification matrix SVGs, curved-text official school seal, inline SVG subject performance chart (Student vs. Class Average), 10-point CGPA, class median/average/highest benchmarks, co-scholastic & learning-habit indicators, optional parent acknowledgement tear-off slip, single-student batch print filter, standalone HTML archive download, and one-click Class Result Broadsheet CSV export.
- **Connected School Productivity**: Live attendance tally bar during roll-call (`Present / Absent / Late / Excused`), keyboard-navigable `Ctrl+K` Quick Jump across all modules, role-scoped real-time notifications across all 10 school roles, and one-click Sign Out All Devices session revocation across all serverless instances.
- **Security & Failsafe Hardening**: Strict CSP (`script-src 'self'; script-src-attr 'none'`), API-level `default-src 'none'` CSP, `HttpOnly`/`SameSite=Lax`/`Secure`/`Priority=High` session cookies, `scrypt` password hashing with server pepper, `Origin: null` and cross-site CSRF blocking, `Content-Length` pre-check and deep-payload node-budget DoS guards, Unicode bidirectional spoofing neutralization, strict PostgREST search-token sanitization, Upstash Redis distributed rate limiting with deliberate tiered degraded policies, secret-scrubbing audit logs, CSV formula-injection protection, and exponential-backoff read retries.

## Required Environment Variables

- `SUPABASE_URL` — Supabase project URL
- `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`) — Supabase service key
- `SESSION_SECRET` — Random secret (32+ characters)
- `PASSWORD_PEPPER` — Random pepper (32+ characters)
- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` — Distributed rate limiting & cross-instance revocation (required in production)
- `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME` — Email verification & OTP delivery
- `CRON_SECRET` — Secret bearer token used by Vercel Cron (`vercel.json` -> `/api/cron?job=smart_reminders` and `storage_compact`)
- `GROQ_KEY` — Optional AI remark generation
- `APP_ORIGIN` — Optional explicit origin override (e.g. `https://app.yourdomain.com`)
- `SESSION_CACHE_TTL_MS` — Optional session cache TTL override in ms (default `3000`, clamped `0..5000`)
- `AUTH_LOGIN_FAIL_CLOSED` — Optional (`1` to fail closed on password login during Redis outage instead of 25% tightened local-degraded cap)

## Database Migrations

Apply in order in your Supabase SQL Editor:
1. `supabase/migrations/20261209_production_hardening.sql` — Atomic RPCs (`next_certificate_number`, `enroll_applicant_atomic`, `rollover_execute_atomic`, `inventory_adjust_stock_atomic`, `import_parents_atomic`), `assessment_scores.is_published`, `school_sequences` with RLS, locked `search_path = pg_catalog, public, pg_temp`, and explicit `REVOKE ALL FROM PUBLIC, anon, authenticated` / `GRANT EXECUTE TO service_role`.
2. `supabase/migrations/20261209_high_concurrency_scale.sql` — Idempotent composite B-tree and partial indexes for O(log N) hot-path queries.
3. `supabase/migrations/20261209_security_definer_lockdown.sql` — Idempotent lockdown migration for existing deployments that hardens all ArixSchool `SECURITY DEFINER` RPCs and `public.school_sequences`.

## v2.2.0 Pre-Production Security & Concurrency Fixes

1. **SECURITY DEFINER Function Lockdown**: All 5 production-hardening RPCs (plus existing ArixSchool RPCs via the idempotent lockdown migration) lock `SET search_path = pg_catalog, public, pg_temp`, schema-qualify all tables in `public`, explicitly `REVOKE ALL` from `PUBLIC`, `anon`, and `authenticated`, `GRANT EXECUTE` exclusively to `service_role`, and enable RLS with privilege revocation on `public.school_sequences`.
2. **Distributed Session & Read-Cache Invalidation**: Short security-aware session TTL (`3000ms`, max `5000ms`) paired with Upstash Redis distributed revocation markers (`arixschool:rev:tok|usr|sch:*`) checked via `MGET` on cache hits so `logout`, `logout_all`, password resets, student deletions, credential rotations, class archiving, and graduations revoke sessions immediately across all Vercel instances. If Redis is degraded/open, cross-request session caching is bypassed automatically while preserving in-flight singleflight coalescing. School read caches (`modulesReadCache`, `v2ReadCache`) use Redis-backed distributed school write epochs (`bumpSchoolReadEpoch`).
3. **Circuit Breaker Single-Probe Lock (`lib/scale-engine.js`)**: `CircuitBreaker` now enforces a strict `probeInFlight` lock in `HALF_OPEN` (blocking all concurrent callers until the single probe finishes), with `releaseProbe()` guaranteed in `finally` blocks and a `probeTimeoutMs` failsafe.
4. **Tiered Degraded Rate-Limit Security Policy (`lib/security.js`)**: `rateLimit()` explicitly distinguishes `distributed` vs. `local-degraded` vs. `local-fallback` vs. `local-dev` enforcement:
   - `tier: 'auth-critical'` (OTP verification, password reset, email OTP login/requests): **fails closed (`503 RATE_LIMIT_DEGRADED`)** in production when Upstash Redis is unavailable.
   - `tier: 'auth-login'` (password login, `logout_all`, destructive operations): tightens local per-instance cap to **25%** (`mode: 'local-degraded'`) or fails closed if `AUTH_LOGIN_FAIL_CLOSED=1`.
   - `tier: 'standard'` (general authenticated APIs): degrades gracefully to bounded local sliding-window fallback (`mode: 'local-fallback'`).
5. **Multi-Instance Load Testing & Staging RPC Verification**:
   - `npm run loadtest:local` spawns 4 independent Node.js worker processes (isolated heaps/caches/breakers) behind real HTTP against shared mock Redis + mock Supabase servers to verify multi-instance throughput, cross-instance `logout_all` revocation, and Redis-outage degraded policies.
   - `npm run loadtest` runs real multi-instance load tests with latency percentiles (`p50`/`p95`/`p99`) and SLO gates against a deployed staging Vercel + Supabase environment.
   - `npm run verify:rpc` probes direct PostgREST RPC and `school_sequences` access against staging/live Supabase using `anon` (and optional `authenticated` JWT) to confirm `42501` permission denial.

## Verification Commands

```bash
# 1. Syntax check all backend, library, frontend, and test scripts
npm run check

# 2. Run full automated unit & security test suite (41 tests)
npm test

# 3. Run local 4-instance real-HTTP cluster load & revocation test
npm run loadtest:local

# 4. Verify unauthorized RPC denial against staging Supabase
SUPABASE_URL=https://your-staging.supabase.co \
SUPABASE_ANON_KEY=your-anon-key \
SUPABASE_AUTHENTICATED_JWT=optional-user-jwt \
npm run verify:rpc

# 5. Run live multi-instance load test against staging deployment
LOADTEST_BASE_URL=https://staging.yourdomain.com \
LOADTEST_CREDENTIALS_JSON='[{"identifier":"TCH-001","password":"..."}]' \
LOADTEST_CONCURRENCY=100 \
LOADTEST_REQUESTS=1000 \
SLO_P95_MS=1200 \
npm run loadtest
```
