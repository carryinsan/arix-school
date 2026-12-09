# ArixSchool 2.0 — Speed-First School Management Platform

Role-scoped school management, attendance, assessments, official report cards, and learning analytics platform designed for Vercel serverless deployment with Supabase.

## Key Capabilities

- **Role-Scoped Workspaces**: Dedicated desktop and mobile portals for Principals (`/principal.html`, `/mprincipal.html`), Teachers (`/teacher.html`, `/mteacher.html`), Students (`/student.html`, `/mstudent.html`), Parents (`/parent.html`), and School Operations (`/enterprise.html`, `/fees.html`, `/librarian.html`, `/timetable.html`, `/academics.html`, `/documents.html`, `/communications.html`, `/transport.html`, `/staff.html`, `/admissions.html`).
- **Official Report Card Studio**: Generate formal, print-ready A4 institutional transcripts for an **entire class** or a **single student** (plus self-service transcripts for students and linked parents), with result filtering (**Exams & Tests**, **Exams Only**, **Tests Only**), server-signed HMAC verification codes (`ARX-VER-XXXX-XXXX-XXXX`) and deterministic 2D verification matrix SVGs, curved-text official school seal, inline SVG subject performance chart (Student vs. Class Average), 10-point CGPA, class median/average/highest benchmarks, co-scholastic & learning-habit indicators, optional parent acknowledgement tear-off slip, single-student batch print filter, standalone HTML archive download, and one-click Class Result Broadsheet CSV export.
- **Connected School Productivity**: Live attendance tally bar during roll-call (`Present / Absent / Late / Excused`), keyboard-navigable `Ctrl+K` Quick Jump across all modules, role-scoped real-time notifications across all 10 school roles, and one-click Sign Out All Devices session revocation.
- **Security & Failsafe Hardening**: Strict CSP (`script-src 'self'; script-src-attr 'none'`), API-level `default-src 'none'` CSP, `HttpOnly`/`SameSite=Lax`/`Secure`/`Priority=High` session cookies, `scrypt` password hashing with server pepper, `Origin: null` and cross-site CSRF blocking, `Content-Length` pre-check and deep-payload node-budget DoS guards, Unicode bidirectional spoofing neutralization, strict PostgREST search-token sanitization, Upstash Redis rate limiting with TTL self-healing, secret-scrubbing audit logs, CSV formula-injection protection, and exponential-backoff read retries.

## Required Environment Variables

- `SUPABASE_URL` — Supabase project URL
- `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`) — Supabase service key
- `SESSION_SECRET` — Random secret (32+ characters)
- `PASSWORD_PEPPER` — Random pepper (32+ characters)
- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` — Rate limiting (required in production)
- `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME` — Email verification & OTP delivery
- `GROQ_KEY` — Optional AI remark generation
- `APP_ORIGIN` — Optional explicit origin override (e.g. `https://app.yourdomain.com`)

## Verification

```bash
npm run check
```

## ArixSchool 2.0 Speed-First Upgrades

- **Personalised Today Dashboard**: Live role-scoped action queues for Principals, Teachers, Students, and Parents — completed tasks disappear automatically.
- **Global Search & Quick Actions (Ctrl+K) + Universal + Create**: Server-side role-scoped search across students, staff, classes, fees, library, notices, and records plus direct authorised actions.
- **Unified Student 360° Profile**: Complete student view with contextual actions, strict role isolation (restricted incidents Principal-only), print-ready fee receipts, and official PDF certificates.
- **Attendance 2.0 & Advanced Gradebook 2.0**: One-screen daily/period roll call (Mark All Present, copy previous day, mandatory past-edit correction reason, monthly report & repeated-absence alerts) and spreadsheet-style gradebook with Tab/Arrow navigation and direct Excel paste.
- **Administration & Operations 2.0**: 10-step School Setup Wizard, 1-click Admissions-to-Enrolment, Academic Year Rollover Assistant, Central Approvals Panel, Common Import Centre (validation & duplicate blocking), Smart Record Linking (no raw UUID entry), Bulk Class Fee Invoices, Inventory Stock Movement Audit, Auto-Numbered PDF Certificate Studio, Unified School Calendar, Idempotent Smart Reminders, Notification Preferences, Activity History, and Secure School Backup Export.

## Production Hardening & Database Migration (v2.0.1)

Apply `supabase/migrations/20261209_production_hardening.sql` in your Supabase SQL Editor to enable Postgres-level atomic RPCs and constraints (`next_certificate_number`, `enroll_applicant_atomic`, `rollover_execute_atomic`, `inventory_adjust_stock_atomic`, `import_parents_atomic`, `assessment_scores.is_published`, and `school_sequences`). All code paths also include guarded optimistic-concurrency and compensating-rollback fallbacks.

- `CRON_SECRET` — Secret bearer token used by Vercel Cron (`vercel.json` -> `/api/cron?job=smart_reminders`, daily at 07:00 UTC) to run automated idempotent smart reminders.

Run syntax and automated tests locally:

```bash
npm run check
npm test
```

## High-Concurrency & Failsafe Scale Hardening (v2.1.0)

- **Constant-Speed Under Extreme Traffic (`lib/scale-engine.js`)**: Singleton pooled Supabase client with timeout-bounded resilient fetch and automatic jittered backoff for idempotent reads; O(1) memory-capped LRU-TTL caches with **Singleflight request coalescing** across sessions, school metadata, `bootstrap`, `today_dashboard`, and `setup_wizard_status` (eliminating thundering-herd DB storms).
- **Unbreakable Rate Limiting & Campus-NAT Support**: Atomic Upstash Redis `/pipeline` rate limiting with an adaptive **Circuit Breaker** and O(1) bounded local sliding-window fallback (zero 503 lockouts during Redis blips), `Retry-After` headers on `429` responses, and campus-NAT-safe IP ceilings paired with strict per-user and per-account brute-force limits.
- **Zero-Bottleneck Database & Cron Operations**: Throttled periodic cleanup of expired sessions/OTP challenges (eliminating concurrent login delete-lock storms), chunked `<=80`-ID PostgREST `.in()` queries, bounded multi-school Cron concurrency with wall-clock timeout budgets, and idempotent scale indexes (`supabase/migrations/20261209_high_concurrency_scale.sql`).
- **Instant Frontend & Edge Delivery**: Client-side in-flight read coalescing, auto-invalidated short-TTL read cache, `429`/`Retry-After` transparent backoff, proportional notification-poll jitter, CSP-compliant `sw.js` (`v4.0`) with Stale-While-Revalidate for `/assets/*`, and Vercel edge `stale-while-revalidate` headers.
