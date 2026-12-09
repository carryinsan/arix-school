-- ============================================================================
-- ArixSchool 2.3 SECURITY DEFINER, Global Default Privilege & Live Audit Lockdown
-- Idempotent migration (safe to apply repeatedly on any existing deployment).
--
-- Hardening Guarantees:
--   1. Revokes CREATE on schema `public` from PUBLIC, anon, and authenticated so
--      untrusted roles can never create shadowing objects in `public`.
--   2. Applies GLOBAL `ALTER DEFAULT PRIVILEGES FOR ROLE <role> REVOKE EXECUTE ON
--      FUNCTIONS FROM PUBLIC` (plus anon/authenticated) AND schema-scoped defaults
--      for EVERY relevant function-creating role (`current_user`, `postgres`,
--      `supabase_admin`, `supabase_auth_admin`, `authenticator`, `service_role`,
--      plus every existing owner of functions in `public`), closing PostgreSQL's
--      global-default EXECUTE inheritance gap.
--   3. Dynamically locks down ALL non-extension SECURITY DEFINER functions in
--      `public` (not limited to a static whitelist!) plus all known ArixSchool
--      server-only RPCs:
--        - Forces strictly trusted `SET search_path = pg_catalog, pg_temp` (NO `public`)
--        - Revokes ALL privileges from PUBLIC, anon, and authenticated
--        - Grants EXECUTE exclusively to `service_role` (non-trigger RPCs only)
--   4. Installs `public.arix_auto_lockdown_security_definer()` + `ddl_command_end`
--      event trigger (with recursion guard) so future CREATE/ALTER FUNCTION DDL
--      is automatically hardened, AND explicitly locks down the event-trigger
--      function itself plus runs a final post-creation lockdown sweep.
--   5. Provides `public.arix_audit_database_security()` (service_role only) to
--      verify actual effective PostgreSQL catalog privileges (`pg_proc`,
--      `has_function_privilege`, `pg_default_acl`, `has_schema_privilege`, RLS).
-- ============================================================================

-- 1. Harden `public` schema creation privileges
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    REVOKE CREATE ON SCHEMA public FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE CREATE ON SCHEMA public FROM authenticated;
  END IF;
END
$$;

-- 2. Apply GLOBAL and schema-scoped default function privilege revocations
--    for every relevant function-creating role administrable by current_user.
--    Note: In PostgreSQL, per-schema `ALTER DEFAULT PRIVILEGES IN SCHEMA public`
--    cannot revoke EXECUTE granted by global default privileges (`defaclnamespace = 0`).
--    Both global (no IN SCHEMA) and schema-scoped revocations are therefore applied.
DO $$
DECLARE
  v_role TEXT;
  v_has_anon BOOLEAN := EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon');
  v_has_auth BOOLEAN := EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated');
BEGIN
  FOR v_role IN
    SELECT DISTINCT r.rolname
    FROM pg_catalog.pg_roles r
    WHERE r.rolname IN (
      current_user,
      'postgres',
      'supabase_admin',
      'supabase_auth_admin',
      'authenticator',
      'service_role'
    )
    OR r.oid IN (
      SELECT DISTINCT p.proowner
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend d
          WHERE d.objid = p.oid AND d.deptype = 'e'
        )
    )
  LOOP
    IF pg_catalog.pg_has_role(current_user, v_role, 'MEMBER') THEN
      BEGIN
        -- Global default privilege revocations (defaclnamespace = 0)
        EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC', v_role);
        IF v_has_anon THEN
          EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM anon', v_role);
        END IF;
        IF v_has_auth THEN
          EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM authenticated', v_role);
        END IF;

        -- Schema-scoped defense-in-depth default revocations in `public`
        EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC', v_role);
        IF v_has_anon THEN
          EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon', v_role);
        END IF;
        IF v_has_auth THEN
          EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM authenticated', v_role);
        END IF;
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE NOTICE '[ArixSchool Security] Skipping ALTER DEFAULT PRIVILEGES for role % due to insufficient_privilege', v_role;
      END;
    END IF;
  END LOOP;
END
$$;

-- 3. Reusable dynamic lockdown function covering ALL non-extension SECURITY DEFINER
--    functions in `public` plus all known server-only ArixSchool RPCs.
CREATE OR REPLACE FUNCTION public.arix_lockdown_security_definer_functions()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_proc RECORD;
  v_locked INTEGER := 0;
  v_known_server_rpcs TEXT[] := ARRAY[
    -- Production hardening RPCs
    'next_certificate_number',
    'enroll_applicant_atomic',
    'rollover_execute_atomic',
    'inventory_adjust_stock_atomic',
    'import_parents_atomic',
    -- Security governance RPCs
    'arix_lockdown_security_definer_functions',
    'arix_auto_lockdown_security_definer',
    'arix_audit_database_security',
    -- Core server-only RPCs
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
  -- Re-entrancy guard prevents infinite recursion when fired from DDL event trigger
  IF pg_catalog.current_setting('arix.lockdown_running', TRUE) = 'on' THEN
    RETURN 0;
  END IF;
  PERFORM pg_catalog.set_config('arix.lockdown_running', 'on', TRUE);

  FOR v_proc IN
    SELECT p.oid::pg_catalog.regprocedure AS sig,
           p.prorettype = 'pg_catalog.event_trigger'::pg_catalog.regtype AS is_event_trigger_fn
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND (p.prosecdef = TRUE OR p.proname = ANY(v_known_server_rpcs))
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE pg_catalog.format('ALTER FUNCTION %s SET search_path = pg_catalog, pg_temp', v_proc.sig);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_proc.sig);
    IF v_has_anon THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM anon', v_proc.sig);
    END IF;
    IF v_has_auth THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM authenticated', v_proc.sig);
    END IF;
    -- Only grant EXECUTE to service_role for callable RPCs (not event trigger handlers)
    IF v_has_srv AND NOT v_proc.is_event_trigger_fn THEN
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_proc.sig);
    END IF;
    v_locked := v_locked + 1;
  END LOOP;

  IF pg_catalog.to_regclass('public.school_sequences') IS NOT NULL THEN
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

  RETURN v_locked;
END;
$$;

-- 4. Event-trigger handler to automatically lock down newly created/altered
--    SECURITY DEFINER functions in `public` going forward.
CREATE OR REPLACE FUNCTION public.arix_auto_lockdown_security_definer()
RETURNS event_trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_catalog.current_setting('arix.lockdown_running', TRUE) = 'on' THEN
    RETURN;
  END IF;
  PERFORM public.arix_lockdown_security_definer_functions();
END;
$$;

-- Explicitly lock down the event-trigger function itself before installing the trigger
REVOKE ALL ON FUNCTION public.arix_auto_lockdown_security_definer() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.arix_auto_lockdown_security_definer() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.arix_auto_lockdown_security_definer() FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON FUNCTION public.arix_auto_lockdown_security_definer() FROM service_role;
  END IF;
END
$$;

-- Install DDL event trigger (failsafe on non-superuser managed tiers)
DO $$
BEGIN
  DROP EVENT TRIGGER IF EXISTS trg_arix_auto_lockdown_security_definer;
  CREATE EVENT TRIGGER trg_arix_auto_lockdown_security_definer
    ON ddl_command_end
    WHEN TAG IN ('CREATE FUNCTION', 'ALTER FUNCTION')
    EXECUTE FUNCTION public.arix_auto_lockdown_security_definer();
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE '[ArixSchool Security] Event trigger creation skipped (requires superuser); global default privileges and manual/CI lockdown remain active.';
END
$$;

-- 5. Live effective-privilege PostgreSQL catalog audit RPC (service_role only).
--    Checks ACTUAL effective ACLs, search_path, global pg_default_acl, schema CREATE,
--    and RLS status — not just static SQL strings.
CREATE OR REPLACE FUNCTION public.arix_audit_database_security()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_has_anon BOOLEAN := EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon');
  v_has_auth BOOLEAN := EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated');
  v_issues JSONB := '[]'::jsonb;
  v_proc RECORD;
  v_def RECORD;
  v_schema_create_ok BOOLEAN := TRUE;
  v_event_fn_locked BOOLEAN := FALSE;
  v_seq_rls_ok BOOLEAN := TRUE;
  v_unhardened_fns JSONB := '[]'::jsonb;
  v_open_default_acls JSONB := '[]'::jsonb;
BEGIN
  -- A. Verify untrusted roles cannot CREATE in `public` schema
  IF pg_catalog.has_schema_privilege('public', 'public', 'CREATE') THEN
    v_schema_create_ok := FALSE;
    v_issues := v_issues || pg_catalog.jsonb_build_array('PUBLIC retains CREATE privilege on schema public');
  END IF;
  IF v_has_anon AND pg_catalog.has_schema_privilege('anon', 'public', 'CREATE') THEN
    v_schema_create_ok := FALSE;
    v_issues := v_issues || pg_catalog.jsonb_build_array('Role anon retains CREATE privilege on schema public');
  END IF;
  IF v_has_auth AND pg_catalog.has_schema_privilege('authenticated', 'public', 'CREATE') THEN
    v_schema_create_ok := FALSE;
    v_issues := v_issues || pg_catalog.jsonb_build_array('Role authenticated retains CREATE privilege on schema public');
  END IF;

  -- B. Verify EVERY non-extension SECURITY DEFINER function in `public`
  FOR v_proc IN
    SELECT p.oid,
           p.oid::pg_catalog.regprocedure::TEXT AS sig,
           p.proname,
           p.proconfig,
           pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
           CASE WHEN v_has_anon THEN pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE') ELSE FALSE END AS anon_exec,
           CASE WHEN v_has_auth THEN pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE') ELSE FALSE END AS auth_exec
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef = TRUE
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    DECLARE
      v_sp TEXT;
      v_sp_ok BOOLEAN := FALSE;
      v_fn_problems TEXT[] := ARRAY[]::TEXT[];
    BEGIN
      SELECT cfg INTO v_sp
      FROM pg_catalog.unnest(COALESCE(v_proc.proconfig, ARRAY[]::TEXT[])) AS cfg
      WHERE cfg LIKE 'search_path=%'
      LIMIT 1;

      IF v_sp IS NULL THEN
        v_fn_problems := pg_catalog.array_append(v_fn_problems, 'missing fixed search_path');
      ELSIF v_sp ~* '\mpublic\M' THEN
        v_fn_problems := pg_catalog.array_append(v_fn_problems, 'search_path includes public: ' || v_sp);
      ELSIF v_sp ~* 'pg_catalog' THEN
        v_sp_ok := TRUE;
      ELSE
        v_fn_problems := pg_catalog.array_append(v_fn_problems, 'untrusted search_path: ' || v_sp);
      END IF;

      IF v_proc.pub_exec THEN
        v_fn_problems := pg_catalog.array_append(v_fn_problems, 'PUBLIC has EXECUTE');
      END IF;
      IF v_proc.anon_exec THEN
        v_fn_problems := pg_catalog.array_append(v_fn_problems, 'anon has EXECUTE');
      END IF;
      IF v_proc.auth_exec THEN
        v_fn_problems := pg_catalog.array_append(v_fn_problems, 'authenticated has EXECUTE');
      END IF;

      IF v_proc.proname = 'arix_auto_lockdown_security_definer' AND pg_catalog.array_length(v_fn_problems, 1) IS NULL AND v_sp_ok THEN
        v_event_fn_locked := TRUE;
      END IF;

      IF pg_catalog.array_length(v_fn_problems, 1) IS NOT NULL THEN
        v_unhardened_fns := v_unhardened_fns || pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object('signature', v_proc.sig, 'problems', v_fn_problems)
        );
        v_issues := v_issues || pg_catalog.jsonb_build_array('Unhardened SECURITY DEFINER function: ' || v_proc.sig);
      END IF;
    END;
  END LOOP;

  IF NOT v_event_fn_locked THEN
    v_issues := v_issues || pg_catalog.jsonb_build_array('Event-trigger function public.arix_auto_lockdown_security_definer() is missing or not fully locked down');
  END IF;

  -- C. Verify effective GLOBAL default function ACLs (`defaclnamespace = 0`) for function owners
  FOR v_def IN
    SELECT DISTINCT r.rolname,
           d.defaclacl::TEXT AS acl_text
    FROM pg_catalog.pg_roles r
    LEFT JOIN pg_catalog.pg_default_acl d
      ON d.defaclrole = r.oid
     AND d.defaclnamespace = 0
     AND d.defaclobjtype = 'f'
    WHERE r.oid IN (
      SELECT DISTINCT p.proowner
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.prosecdef = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend dep
          WHERE dep.objid = p.oid AND dep.deptype = 'e'
        )
    )
  LOOP
    -- In PostgreSQL, NULL defaclacl means default (PUBLIC gets EXECUTE), and `=X/` grants EXECUTE to PUBLIC
    IF v_def.acl_text IS NULL OR v_def.acl_text ~ '(^|[,{])=X/' THEN
      v_open_default_acls := v_open_default_acls || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object('role', v_def.rolname, 'global_defacl', COALESCE(v_def.acl_text, 'DEFAULT (PUBLIC=X)'))
      );
      v_issues := v_issues || pg_catalog.jsonb_build_array('Role ' || v_def.rolname || ' still grants global default EXECUTE on functions to PUBLIC');
    END IF;
  END LOOP;

  -- D. Verify `public.school_sequences` RLS and privileges
  IF pg_catalog.to_regclass('public.school_sequences') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'school_sequences' AND c.relrowsecurity = TRUE
    ) THEN
      v_seq_rls_ok := FALSE;
      v_issues := v_issues || pg_catalog.jsonb_build_array('public.school_sequences does not have RLS enabled');
    END IF;
    IF v_has_anon AND pg_catalog.has_table_privilege('anon', 'public.school_sequences', 'SELECT') THEN
      v_seq_rls_ok := FALSE;
      v_issues := v_issues || pg_catalog.jsonb_build_array('anon has SELECT on public.school_sequences');
    END IF;
    IF v_has_auth AND pg_catalog.has_table_privilege('authenticated', 'public.school_sequences', 'SELECT') THEN
      v_seq_rls_ok := FALSE;
      v_issues := v_issues || pg_catalog.jsonb_build_array('authenticated has SELECT on public.school_sequences');
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', pg_catalog.jsonb_array_length(v_issues) = 0,
    'audited_at', NOW(),
    'checks', pg_catalog.jsonb_build_object(
      'public_schema_create_revoked', v_schema_create_ok,
      'event_trigger_function_locked', v_event_fn_locked,
      'school_sequences_locked', v_seq_rls_ok,
      'unhardened_security_definer_functions', v_unhardened_fns,
      'open_global_default_function_acls', v_open_default_acls
    ),
    'issues', v_issues
  );
END;
$$;

-- 6. Final post-creation lockdown sweep: guarantees ALL SECURITY DEFINER functions
--    (including arix_lockdown_security_definer_functions, arix_auto_lockdown_security_definer,
--    arix_audit_database_security, and every other SECURITY DEFINER function in `public`)
--    are locked down after creation.
SELECT public.arix_lockdown_security_definer_functions();
