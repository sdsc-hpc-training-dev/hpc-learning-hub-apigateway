import type { MigrationInterface, QueryRunner } from 'typeorm';

const assertNewTablesOwnerOnly = `
  DO $acl$
  BEGIN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))
      ) AS acl
      WHERE c.oid IN ('public.auth_identities'::regclass,
        'public.oidc_login_transactions'::regclass, 'public.account_role_audit'::regclass)
        AND acl.grantee <> c.relowner
    ) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
      CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) AS acl
      WHERE c.oid IN ('public.auth_identities'::regclass,
        'public.oidc_login_transactions'::regclass, 'public.account_role_audit'::regclass)
        AND a.attnum > 0 AND NOT a.attisdropped AND acl.grantee <> c.relowner
    ) THEN
      RAISE EXCEPTION 'New pilot auth tables must have owner-only table and column ACLs';
    END IF;
  END
  $acl$;
`;

const runtimeAcl = `
  CREATE FUNCTION public.cilogon_pilot_runtime_ready(target name)
  RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog
  AS $check$
    WITH expected(relation, table_acl, select_columns, insert_columns, update_columns) AS (
      SELECT relation, '{SELECT}'::text[], '{}'::text[], '{}'::text[], '{}'::text[]
      FROM unnest(ARRAY[
        'catalog_snapshots', 'training_materials', 'people', 'content_resources',
        'content_resource_files', 'event_editions', 'event_series',
        'event_series_editions', 'event_series_aliases', 'event_materials',
        'material_instructors', 'material_resources', 'material_topics',
        'material_tools', 'material_systems', 'topics', 'tools', 'systems',
        'topic_aliases', 'tool_aliases', 'system_aliases',
        'curated_learning_paths', 'curated_path_items'
      ]) AS relation
      UNION ALL VALUES
        ('users', '{}'::text[], '{id,username,email,role}'::text[], '{username}'::text[], '{}'::text[]),
        ('auth_identities', '{}', '{issuer,subject,user_id}', '{issuer,subject,user_id}', '{}'),
        ('oidc_login_transactions', '{DELETE}',
          '{state_hash,browser_binding_hash,nonce,pkce_verifier,expires_at,consumed_at}',
          '{state_hash,browser_binding_hash,nonce,pkce_verifier,expires_at}', '{consumed_at}'),
        ('auth_sessions', '{}',
          '{id,user_id,token_hash,expires_at,idle_expires_at,last_seen_at,revoked_at,browser_binding_hash}',
          '{user_id,token_hash,expires_at,idle_expires_at,last_seen_at,browser_binding_hash}',
          '{last_seen_at,idle_expires_at,revoked_at}'),
        ('personal_learning_paths', '{SELECT,INSERT,DELETE}', '{}', '{}', '{title,description,updated_at}'),
        ('personal_path_items', '{SELECT,INSERT,DELETE}', '{}', '{}', '{}'),
        ('bookmarks', '{SELECT,INSERT,DELETE}', '{}', '{}', '{}'),
        ('site_feedback', '{INSERT}', '{}', '{}', '{}'),
        ('auth_challenges', '{}', '{}', '{}', '{}'),
        ('account_role_audit', '{}', '{}', '{}', '{}'),
        ('migrations', '{}', '{}', '{}', '{}')
    ), protected AS (
      SELECT to_regclass('public.' || relation) AS oid, expected.* FROM expected
    ), table_privileges AS (
      SELECT unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS privilege
      UNION ALL
      SELECT 'MAINTAIN' WHERE current_setting('server_version_num')::int >= 170000
    )
    SELECT EXISTS (
      SELECT FROM pg_roles r
      WHERE r.rolname = target AND r.rolcanlogin
        AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
        AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid)
        AND NOT EXISTS (
          SELECT FROM pg_shdepend d WHERE d.refclassid = 'pg_authid'::regclass
            AND d.refobjid = r.oid AND d.deptype = 'o'
        )
    )
    AND has_database_privilege(target, current_database(), 'CONNECT')
    AND NOT has_database_privilege(target, current_database(), 'TEMPORARY, CREATE')
    AND has_schema_privilege(target, 'public', 'USAGE')
    AND NOT EXISTS (SELECT FROM pg_namespace n WHERE has_schema_privilege(target, n.oid, 'CREATE'))
    AND EXISTS (
      SELECT FROM pg_attrdef d
      JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
      WHERE d.adrelid = to_regclass('public.users') AND a.attname = 'role'
        AND a.attnotnull AND a.atttypid = 'public.user_role_enum'::regtype
        AND pg_get_expr(d.adbin, d.adrelid) = quote_literal('LEARNER') || '::public.user_role_enum'
    )
    AND NOT EXISTS (
      SELECT FROM protected p CROSS JOIN table_privileges t
      WHERE p.oid IS NULL
        OR has_table_privilege(target, p.oid, t.privilege) <> (t.privilege = ANY(p.table_acl))
        OR has_table_privilege(target, p.oid, t.privilege || ' WITH GRANT OPTION')
    )
    AND NOT EXISTS (
      SELECT FROM protected p JOIN pg_attribute a ON a.attrelid = p.oid
      CROSS JOIN LATERAL (VALUES
        ('SELECT', p.select_columns), ('INSERT', p.insert_columns),
        ('UPDATE', p.update_columns), ('REFERENCES', '{}'::text[])
      ) AS c(privilege, columns)
      WHERE a.attnum > 0 AND NOT a.attisdropped
        AND (
          has_column_privilege(target, p.oid, a.attnum, c.privilege)
            <> (c.privilege = ANY(p.table_acl) OR a.attname::text = ANY(c.columns))
          OR has_column_privilege(target, p.oid, a.attnum, c.privilege || ' WITH GRANT OPTION')
        )
    );
  $check$;
  REVOKE ALL ON FUNCTION public.cilogon_pilot_runtime_ready(name) FROM PUBLIC;
`;

export class CilogonPilot1793952000000 implements MigrationInterface {
  name = 'CilogonPilot1793952000000';

  async up(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) {
      throw new Error('CILogon pilot migration requires a transaction');
    }
    await runner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM public.migrations
                   WHERE name = 'CILogonUpdate1791955721334' OR timestamp = 1791955721334)
          OR to_regclass('public.auth_identities') IS NOT NULL
          OR to_regclass('public.oidc_login_transactions') IS NOT NULL
          OR to_regclass('public.account_role_audit') IS NOT NULL
          OR NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'users'
              AND column_name = 'password_hash' AND data_type = 'text' AND is_nullable = 'NO'
          )
          OR EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND (
              (table_name = 'users' AND column_name IN ('last_login_at', 'display_name'))
              OR (table_name = 'auth_sessions' AND column_name IN ('idle_expires_at', 'browser_binding_hash'))
            )
          )
        THEN
          RAISE EXCEPTION 'Unexpected pre-pilot schema; stop and reconcile before rollout';
        END IF;
      END $$;

      ALTER TABLE public.users
        ALTER COLUMN password_hash DROP NOT NULL,
        ALTER COLUMN email DROP NOT NULL,
        ALTER COLUMN role SET DEFAULT 'LEARNER'::public.user_role_enum;

      -- NULL identifies existing password sessions, which never authenticate in the pilot.
      ALTER TABLE public.auth_sessions
        ADD COLUMN idle_expires_at timestamptz,
        ADD COLUMN browser_binding_hash text,
        ADD CONSTRAINT auth_sessions_pilot_binding_pair
          CHECK ((idle_expires_at IS NULL) = (browser_binding_hash IS NULL));
      CREATE INDEX auth_sessions_active_binding ON public.auth_sessions (browser_binding_hash)
        WHERE revoked_at IS NULL AND browser_binding_hash IS NOT NULL;

      CREATE TABLE public.auth_identities (
        issuer text NOT NULL,
        subject text NOT NULL,
        user_id uuid NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE RESTRICT,
        PRIMARY KEY (issuer, subject)
      );
      CREATE TABLE public.oidc_login_transactions (
        state_hash text PRIMARY KEY,
        browser_binding_hash text NOT NULL,
        nonce text NOT NULL,
        pkce_verifier text NOT NULL,
        expires_at timestamptz NOT NULL,
        consumed_at timestamptz
      );
      CREATE INDEX oidc_login_transactions_expiry ON public.oidc_login_transactions (expires_at);
      CREATE INDEX oidc_login_transactions_binding ON public.oidc_login_transactions (browser_binding_hash);

      CREATE TABLE public.account_role_audit (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        target_user_id uuid NOT NULL,
        previous_role public.user_role_enum NOT NULL,
        new_role public.user_role_enum NOT NULL,
        ticket text NOT NULL,
        operator_login text NOT NULL DEFAULT session_user,
        changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
    `);
    await runner.query(assertNewTablesOwnerOnly);
    await runner.query(runtimeAcl);
  }

  down(): Promise<void> {
    return Promise.reject(
      new Error(
        'CILogon pilot rollback is flag-off; refusing to discard account or audit data',
      ),
    );
  }
}
