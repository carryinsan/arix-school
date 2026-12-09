-- ============================================================================
-- ArixSchool 2.0 Production Hardening Migration
-- Covers:
--   1. Draft vs. Published Assessment Scores (`is_published`, `published_at`)
--   2. Atomic Certificate Numbering (`school_sequences` + `next_certificate_number`)
--   3. Transactional Admission-to-Enrolment (`enroll_applicant_atomic`)
--   4. Transactional Academic Year Rollover (`rollover_execute_atomic`)
--   5. Atomic Inventory Stock Adjustment (`inventory_adjust_stock_atomic`)
--   6. Atomic Parent Batch Import (`import_parents_atomic`)
--   7. Unique Certificate Number Constraint per School
-- ============================================================================

-- 1. Assessment score publication status (existing published rows default to TRUE)
ALTER TABLE IF EXISTS assessment_scores
  ADD COLUMN IF NOT EXISTS is_published BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_assessment_scores_published
  ON assessment_scores (school_id, student_id, is_published);

-- 2. Atomic per-school sequence counter table (for certificates and future serial docs)
CREATE TABLE IF NOT EXISTS school_sequences (
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  seq_key TEXT NOT NULL,
  last_value INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (school_id, seq_key)
);

CREATE OR REPLACE FUNCTION next_certificate_number(p_school_id UUID, p_year INTEGER)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_key TEXT := 'CERT-' || p_year::TEXT;
  v_seed INTEGER;
  v_next INTEGER;
BEGIN
  -- Seed from existing certificates if counter not yet initialized
  SELECT COALESCE(MAX(
    CASE
      WHEN (data->>'certificate_number') ~ ('^CERT-' || p_year::TEXT || '-[0-9]+$')
      THEN SUBSTRING((data->>'certificate_number') FROM '[0-9]+$')::INTEGER
      ELSE 0
    END
  ), 0)
  INTO v_seed
  FROM school_module_records
  WHERE school_id = p_school_id AND module_key = 'certificates';

  INSERT INTO school_sequences (school_id, seq_key, last_value, updated_at)
  VALUES (p_school_id, v_key, v_seed + 1, NOW())
  ON CONFLICT (school_id, seq_key)
  DO UPDATE SET
    last_value = GREATEST(school_sequences.last_value, v_seed) + 1,
    updated_at = NOW()
  RETURNING last_value INTO v_next;

  RETURN v_next;
END;
$$;

-- Enforce unique certificate_number per school for non-archived certificates
CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_certificate_number_per_school
  ON school_module_records (school_id, (LOWER(TRIM(data->>'certificate_number'))))
  WHERE module_key = 'certificates' AND status <> 'archived' AND (data->>'certificate_number') IS NOT NULL;

-- 3. Transactional Admission-to-Enrolment RPC with row-level locking & duplicate prevention
CREATE OR REPLACE FUNCTION enroll_applicant_atomic(
  p_school_id UUID,
  p_actor_id UUID,
  p_admission_id UUID,
  p_expected_version INTEGER,
  p_class_id UUID,
  p_roll_no TEXT,
  p_student_login_id TEXT,
  p_student_full_name TEXT,
  p_student_salt TEXT,
  p_student_hash TEXT,
  p_student_mobile TEXT,
  p_create_parent BOOLEAN,
  p_parent_login_id TEXT,
  p_parent_full_name TEXT,
  p_parent_email TEXT,
  p_parent_salt TEXT,
  p_parent_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_adm RECORD;
  v_student_id UUID;
  v_parent_id UUID;
  v_new_data JSONB;
BEGIN
  SELECT * INTO v_adm
  FROM school_module_records
  WHERE id = p_admission_id AND school_id = p_school_id AND module_key = 'admissions'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'not_found');
  END IF;

  IF v_adm.status = 'enrolled' OR COALESCE(v_adm.data->>'status', '') = 'enrolled' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'already_enrolled');
  END IF;

  IF v_adm.version <> p_expected_version THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'version_conflict');
  END IF;

  IF p_roll_no IS NOT NULL AND p_roll_no <> '' THEN
    IF EXISTS (
      SELECT 1 FROM student_profiles
      WHERE school_id = p_school_id AND class_id = p_class_id AND roll_no = p_roll_no
    ) THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'duplicate_roll');
    END IF;
  END IF;

  INSERT INTO school_users (school_id, role, login_id, full_name, password_salt, password_hash, active)
  VALUES (p_school_id, 'student', p_student_login_id, p_student_full_name, p_student_salt, p_student_hash, TRUE)
  RETURNING id INTO v_student_id;

  INSERT INTO student_profiles (school_id, user_id, class_id, roll_no, mobile)
  VALUES (p_school_id, v_student_id, p_class_id, p_roll_no, p_student_mobile);

  IF p_create_parent AND p_parent_full_name IS NOT NULL THEN
    INSERT INTO school_users (school_id, role, login_id, email, full_name, password_salt, password_hash, active)
    VALUES (p_school_id, 'parent', p_parent_login_id, p_parent_email, p_parent_full_name, p_parent_salt, p_parent_hash, TRUE)
    RETURNING id INTO v_parent_id;

    INSERT INTO parent_student_links (school_id, parent_id, student_id)
    VALUES (p_school_id, v_parent_id, v_student_id);
  END IF;

  v_new_data := COALESCE(v_adm.data, '{}'::jsonb) || jsonb_build_object('status', 'enrolled', 'enrolled_student_id', v_student_id);

  UPDATE school_module_records
  SET data = v_new_data,
      status = 'enrolled',
      student_id = v_student_id,
      class_id = p_class_id,
      updated_by = p_actor_id,
      updated_at = NOW(),
      version = v_adm.version + 1
  WHERE id = p_admission_id AND school_id = p_school_id;

  RETURN jsonb_build_object('ok', TRUE, 'student_id', v_student_id, 'parent_id', v_parent_id);
END;
$$;

-- 4. Transactional Academic Year Rollover RPC
CREATE OR REPLACE FUNCTION rollover_execute_atomic(
  p_school_id UUID,
  p_actor_id UUID,
  p_from_class_id UUID,
  p_to_class_id UUID,
  p_mode TEXT,
  p_student_ids UUID[],
  p_graduation_year TEXT,
  p_next_academic_year TEXT,
  p_copy_timetable BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_count
  FROM student_profiles sp
  JOIN school_users su ON su.id = sp.user_id AND su.school_id = sp.school_id
  WHERE sp.school_id = p_school_id
    AND sp.class_id = p_from_class_id
    AND su.role = 'student'
    AND su.active = TRUE
    AND sp.user_id = ANY(p_student_ids);

  IF v_count <> COALESCE(array_length(p_student_ids, 1), 0) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'stale_roster', 'message', 'One or more students are no longer active in the source class.');
  END IF;

  IF p_mode = 'promote' THEN
    UPDATE student_profiles
    SET class_id = p_to_class_id
    WHERE school_id = p_school_id
      AND class_id = p_from_class_id
      AND user_id = ANY(p_student_ids);
  ELSIF p_mode = 'graduate' THEN
    INSERT INTO school_module_records (school_id, module_key, title, data, status, student_id, created_by, updated_by)
    SELECT p_school_id, 'alumni', su.full_name,
           jsonb_build_object('full_name', su.full_name, 'student_id', su.id, 'graduation_year', p_graduation_year, 'consent_to_contact', FALSE),
           'active', su.id, p_actor_id, p_actor_id
    FROM school_users su
    WHERE su.school_id = p_school_id
      AND su.id = ANY(p_student_ids)
      AND NOT EXISTS (
        SELECT 1 FROM school_module_records al
        WHERE al.school_id = p_school_id AND al.module_key = 'alumni' AND al.student_id = su.id
      );

    UPDATE school_users
    SET active = FALSE
    WHERE school_id = p_school_id AND role = 'student' AND id = ANY(p_student_ids);
  ELSE
    RETURN jsonb_build_object('ok', FALSE, 'error', 'invalid_mode', 'message', 'Unsupported rollover mode.');
  END IF;

  IF p_next_academic_year IS NOT NULL AND p_next_academic_year <> '' THEN
    IF NOT EXISTS (
      SELECT 1 FROM school_module_records
      WHERE school_id = p_school_id AND module_key = 'academic_years' AND title = p_next_academic_year AND status <> 'archived'
    ) THEN
      INSERT INTO school_module_records (school_id, module_key, title, data, status, created_by, updated_by)
      VALUES (p_school_id, 'academic_years', p_next_academic_year,
              jsonb_build_object('year_name', p_next_academic_year, 'status', 'planning'),
              'active', p_actor_id, p_actor_id);
    END IF;
  END IF;

  IF p_copy_timetable AND p_to_class_id IS NOT NULL THEN
    INSERT INTO school_module_records (school_id, module_key, title, data, status, class_id, created_by, updated_by)
    SELECT p_school_id, 'timetable', r.title,
           COALESCE(r.data, '{}'::jsonb) || jsonb_build_object('class_id', p_to_class_id, 'academic_year', COALESCE(p_next_academic_year, r.data->>'academic_year', '')),
           'draft', p_to_class_id, p_actor_id, p_actor_id
    FROM school_module_records r
    WHERE r.school_id = p_school_id AND r.module_key = 'timetable' AND r.class_id = p_from_class_id AND r.status <> 'archived';
  END IF;

  RETURN jsonb_build_object('ok', TRUE, 'count', v_count);
END;
$$;

-- 5. Atomic Inventory Stock Adjustment RPC (rejects negative stock + detects concurrent conflicts)
CREATE OR REPLACE FUNCTION inventory_adjust_stock_atomic(
  p_school_id UUID,
  p_actor_id UUID,
  p_actor_name TEXT,
  p_item_id UUID,
  p_expected_version INTEGER,
  p_movement_type TEXT,
  p_delta NUMERIC,
  p_counterparty TEXT,
  p_notes TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_item RECORD;
  v_cur_qty NUMERIC;
  v_new_qty NUMERIC;
  v_new_ver INTEGER;
BEGIN
  SELECT * INTO v_item
  FROM school_module_records
  WHERE id = p_item_id AND school_id = p_school_id AND module_key = 'inventory'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'not_found');
  END IF;

  IF v_item.version <> p_expected_version THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'version_conflict');
  END IF;

  v_cur_qty := COALESCE((v_item.data->>'quantity')::NUMERIC, 0);
  v_new_qty := v_cur_qty + p_delta;

  IF v_new_qty < 0 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'insufficient_stock', 'current_quantity', v_cur_qty);
  END IF;

  v_new_ver := v_item.version + 1;

  UPDATE school_module_records
  SET data = COALESCE(v_item.data, '{}'::jsonb) || jsonb_build_object('quantity', v_new_qty),
      updated_by = p_actor_id,
      updated_at = NOW(),
      version = v_new_ver
  WHERE id = p_item_id AND school_id = p_school_id;

  INSERT INTO school_module_records (school_id, module_key, title, data, status, created_by, updated_by)
  VALUES (
    p_school_id,
    'inventory_movements',
    UPPER(p_movement_type) || ': ' || v_item.title || ' (' || CASE WHEN p_delta > 0 THEN '+' ELSE '' END || p_delta::TEXT || ')',
    jsonb_build_object(
      'item_id', p_item_id,
      'item_name', v_item.title,
      'movement_type', p_movement_type,
      'quantity_delta', p_delta,
      'balance_after', v_new_qty,
      'actor_name', p_actor_name,
      'counterparty', COALESCE(p_counterparty, ''),
      'notes', COALESCE(p_notes, '')
    ),
    'active',
    p_actor_id,
    p_actor_id
  );

  RETURN jsonb_build_object('ok', TRUE, 'previous_quantity', v_cur_qty, 'new_quantity', v_new_qty, 'version', v_new_ver);
END;
$$;

-- 6. Atomic Parent Batch Import RPC
CREATE OR REPLACE FUNCTION import_parents_atomic(
  p_school_id UUID,
  p_parents JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_row JSONB;
  v_parent_id UUID;
  v_count INTEGER := 0;
BEGIN
  FOR v_row IN SELECT * FROM jsonb_array_elements(p_parents)
  LOOP
    INSERT INTO school_users (school_id, role, login_id, email, full_name, password_salt, password_hash, active)
    VALUES (
      p_school_id,
      'parent',
      v_row->>'login_id',
      NULLIF(v_row->>'email', ''),
      v_row->>'full_name',
      v_row->>'password_salt',
      v_row->>'password_hash',
      TRUE
    )
    RETURNING id INTO v_parent_id;

    INSERT INTO parent_student_links (school_id, parent_id, student_id)
    VALUES (p_school_id, v_parent_id, (v_row->>'student_id')::UUID);

    v_count := v_count + 1;
  END LOOP;

  RETURN jsonb_build_object('ok', TRUE, 'count', v_count);
END;
$$;
