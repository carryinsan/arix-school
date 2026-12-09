-- ============================================================================
-- ArixSchool 2.2 SECURITY DEFINER & Privilege Lockdown Migration (Idempotent)
-- Safe to apply on any existing deployment that already ran earlier migrations.
--
-- 1. Forces `search_path = pg_catalog, public, pg_temp` on all ArixSchool
--    SECURITY DEFINER functions in `public`.
-- 2. Revokes EXECUTE from PUBLIC, anon, and authenticated on every such function.
-- 3. Grants EXECUTE exclusively to `service_role`.
-- 4. Enables RLS and revokes PUBLIC/anon/authenticated privileges on
--    `public.school_sequences`.
-- ============================================================================

DO $$
DECLARE
  v_proc RECORD;
  v_target_names TEXT[] := ARRAY[
    -- Production hardening RPCs
    'next_certificate_number',
    'enroll_applicant_atomic',
    'rollover_execute_atomic',
    'inventory_adjust_stock_atomic',
    'import_parents_atomic',
    -- Core server-only RPCs (hardened automatically if present in public schema)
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
  v_has_anon BOOLEAN := EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon');
  v_has_auth BOOLEAN := EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated');
  v_has_srv  BOOLEAN := EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role');
BEGIN
  FOR v_proc IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND (p.prosecdef = TRUE OR p.proname = ANY(v_target_names))
      AND p.proname = ANY(v_target_names)
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public, pg_temp', v_proc.sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_proc.sig);
    IF v_has_anon THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', v_proc.sig);
    END IF;
    IF v_has_auth THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', v_proc.sig);
    END IF;
    IF v_has_srv THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_proc.sig);
    END IF;
  END LOOP;

  IF to_regclass('public.school_sequences') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.school_sequences ENABLE ROW LEVEL SECURITY';
    EXECUTE 'REVOKE ALL ON TABLE public.school_sequences FROM PUBLIC';
    IF v_has_anon THEN
      EXECUTE 'REVOKE ALL ON TABLE public.school_sequences FROM anon';
    END IF;
    IF v_has_auth THEN
      EXECUTE 'REVOKE ALL ON TABLE public.school_sequences FROM authenticated';
    END IF;
    IF v_has_srv THEN
      EXECUTE 'GRANT ALL ON TABLE public.school_sequences TO service_role';
    END IF;
  END IF;
END
$$;
