\set ON_ERROR_STOP on
-- Run as the object owner with -v runtime_role=<dedicated, precreated LOGIN>.
-- Never use the owner, ingestion, operator, or currently deployed runtime role.
BEGIN;
SELECT set_config('learning_hub.pilot_runtime', :'runtime_role', true);

DO $grants$
DECLARE
  runtime name := current_setting('learning_hub.pilot_runtime');
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_roles r WHERE r.rolname = runtime AND r.rolcanlogin
      AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
      AND NOT EXISTS (
        SELECT FROM pg_shdepend d WHERE d.refclassid = 'pg_authid'::regclass
          AND d.refobjid = r.oid AND d.deptype = 'o'
      )
  ) OR runtime = current_user OR has_schema_privilege(runtime, 'public', 'CREATE')
  THEN
    RAISE EXCEPTION 'Pilot runtime must be a dedicated nonowner login without memberships or public CREATE';
  END IF;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), runtime);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', runtime);
  EXECUTE format('GRANT SELECT ON
    public.catalog_snapshots, public.training_materials, public.people,
    public.content_resources, public.content_resource_files, public.event_editions,
    public.event_series, public.event_series_editions, public.event_series_aliases,
    public.event_materials, public.material_instructors, public.material_resources,
    public.material_topics, public.material_tools, public.material_systems,
    public.topics, public.tools, public.systems, public.topic_aliases,
    public.tool_aliases, public.system_aliases, public.curated_learning_paths,
    public.curated_path_items TO %I', runtime);
  EXECUTE format('GRANT INSERT ON public.site_feedback TO %I', runtime);

  EXECUTE format('GRANT SELECT (id, username, email, role), INSERT (username)
    ON public.users TO %I', runtime);
  EXECUTE format('GRANT SELECT (issuer, subject, user_id), INSERT (issuer, subject, user_id)
    ON public.auth_identities TO %I', runtime);
  EXECUTE format('GRANT SELECT (state_hash, browser_binding_hash, nonce, pkce_verifier, expires_at),
    INSERT (state_hash, browser_binding_hash, nonce, pkce_verifier, expires_at),
    DELETE ON public.oidc_login_transactions TO %I', runtime);
  EXECUTE format('GRANT SELECT (id, user_id, token_hash, expires_at, idle_expires_at, last_seen_at, revoked_at),
    INSERT (user_id, token_hash, expires_at, idle_expires_at, last_seen_at),
    UPDATE (last_seen_at, idle_expires_at, revoked_at) ON public.auth_sessions TO %I', runtime);
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON public.bookmarks, public.personal_path_items TO %I', runtime);
  EXECUTE format('GRANT SELECT, INSERT, DELETE, UPDATE (title, description, updated_at)
    ON public.personal_learning_paths TO %I', runtime);

  -- Inspect effective privileges (including PUBLIC and preexisting column ACLs).
  IF has_table_privilege(runtime, 'public.users', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER')
    OR has_any_column_privilege(runtime, 'public.users', 'UPDATE, REFERENCES')
    OR EXISTS (
      SELECT FROM information_schema.columns c
      WHERE c.table_schema = 'public' AND c.table_name = 'users' AND (
        has_column_privilege(runtime, 'public.users', c.column_name, 'INSERT')
          <> (c.column_name = 'username')
        OR has_column_privilege(runtime, 'public.users', c.column_name, 'SELECT')
          <> (c.column_name IN ('id', 'username', 'email', 'role'))
      )
    )
    OR has_any_column_privilege(runtime, 'public.auth_challenges', 'SELECT, INSERT, UPDATE, REFERENCES')
    OR has_table_privilege(runtime, 'public.auth_challenges', 'DELETE, TRUNCATE, TRIGGER')
    OR has_any_column_privilege(runtime, 'public.account_role_audit', 'SELECT, INSERT, UPDATE, REFERENCES')
    OR has_table_privilege(runtime, 'public.account_role_audit', 'DELETE, TRUNCATE, TRIGGER')
    OR has_any_column_privilege(runtime, 'public.site_feedback', 'SELECT, UPDATE, REFERENCES')
    OR has_table_privilege(runtime, 'public.site_feedback', 'DELETE, TRUNCATE, TRIGGER')
  THEN
    RAISE EXCEPTION 'Unexpected effective pilot privileges; stop and reconcile grants';
  END IF;
END
$grants$;
COMMIT;
