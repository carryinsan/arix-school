-- ============================================================================
-- ArixSchool 2.1 High-Concurrency & Constant-Speed Scale Indexes
-- Idempotent migration (safe to run multiple times on existing deployments).
-- Ensures O(log N) query execution under unusually high concurrent traffic.
-- ============================================================================

-- 1. Session & authentication hot paths
CREATE INDEX IF NOT EXISTS idx_login_sessions_token_expires
  ON login_sessions (token_hash, expires_at);

CREATE INDEX IF NOT EXISTS idx_login_sessions_expires_at
  ON login_sessions (expires_at);

CREATE INDEX IF NOT EXISTS idx_login_sessions_user_id
  ON login_sessions (user_id);

-- 2. User lookup & role-scoped listings
CREATE INDEX IF NOT EXISTS idx_school_users_school_role_active
  ON school_users (school_id, role, active);

CREATE INDEX IF NOT EXISTS idx_school_users_login_id
  ON school_users (login_id);

CREATE INDEX IF NOT EXISTS idx_school_users_email_role
  ON school_users (email, role)
  WHERE email IS NOT NULL;

-- 3. Student profiles & parent-student links
CREATE INDEX IF NOT EXISTS idx_student_profiles_school_class
  ON student_profiles (school_id, class_id);

CREATE INDEX IF NOT EXISTS idx_parent_student_links_school_student
  ON parent_student_links (school_id, student_id);

CREATE INDEX IF NOT EXISTS idx_parent_student_links_school_parent
  ON parent_student_links (school_id, parent_id);

-- 4. Attendance & assessment hot paths
CREATE INDEX IF NOT EXISTS idx_attendance_school_class_date
  ON attendance (school_id, class_id, attendance_date DESC);

CREATE INDEX IF NOT EXISTS idx_attendance_school_student_date
  ON attendance (school_id, student_id, attendance_date DESC);

-- 5. Module records (timetable, homework, calendar, fees, certificates, etc.)
CREATE INDEX IF NOT EXISTS idx_module_records_school_mod_status_created
  ON school_module_records (school_id, module_key, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_module_records_school_student
  ON school_module_records (school_id, student_id)
  WHERE student_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_module_records_school_class
  ON school_module_records (school_id, class_id)
  WHERE class_id IS NOT NULL;

-- 6. Notifications & audit logs
CREATE INDEX IF NOT EXISTS idx_user_notifications_school_user_read_created
  ON user_notifications (school_id, user_id, is_read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_events_school_created
  ON audit_events (school_id, created_at DESC);
