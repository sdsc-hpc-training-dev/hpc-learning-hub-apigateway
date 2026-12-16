import type { MigrationInterface, QueryRunner } from 'typeorm';

// One additive transition for the coupled private readers. Never auto-enable on upgrade.
export class PrivateLearning1797446400000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive)
      throw new Error('Use a transactional migration');
    await runner.query(step1);
    // Pin the complete effective privilege matrix, including every new private relation.
    await runner.query(step2);
  }
  down(): Promise<void> {
    return Promise.reject(
      new Error('Disable the pilot and preserve learner history'),
    );
  }
}
const step1 = `
 DO $check$
 BEGIN
 IF ARRAY(SELECT timestamp::text || ':' || name FROM public.migrations ORDER BY id) NOT IN (
 ARRAY['1788856392276:EnablePgvector1788856392276','1788893479707:CreateIngestionPersistence1788893479707','1789142400000:CreateCuratedLearningPaths1789142400000','1790723644950:CreateAuthenticationTables1790723644950','1791487659372:CreateBookmarks1791487659372','1791532800000:AddEventDestinations1791532800000','1791561600000:CreateSiteFeedback1791561600000','1793952000000:CilogonPilot1793952000000','1794009600000:CreateLearnerProfiles1794009600000','1794528000000:CreateBugReports1794528000000'],
ARRAY['1788856392276:EnablePgvector1788856392276','1788893479707:CreateIngestionPersistence1788893479707','1789142400000:CreateCuratedLearningPaths1789142400000','1790723644950:CreateAuthenticationTables1790723644950','1791487659372:CreateBookmarks1791487659372','1791532800000:AddEventDestinations1791532800000','1791561600000:CreateSiteFeedback1791561600000','1793952000000:CilogonPilot1793952000000','1794528000000:CreateBugReports1794528000000','1794009600000:CreateLearnerProfiles1794009600000'],
ARRAY['1788856392276:EnablePgvector1788856392276','1788893479707:CreateIngestionPersistence1788893479707','1789142400000:CreateCuratedLearningPaths1789142400000','1790723644950:CreateAuthenticationTables1790723644950','1791487659372:CreateBookmarks1791487659372','1791532800000:AddEventDestinations1791532800000','1791561600000:CreateSiteFeedback1791561600000','1794528000000:CreateBugReports1794528000000','1793952000000:CilogonPilot1793952000000','1794009600000:CreateLearnerProfiles1794009600000']
 ) THEN RAISE EXCEPTION 'Unsupported private predecessor'; END IF;
 END $check$;
 CREATE TABLE public.pilot_policy (
   singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
   enabled boolean NOT NULL DEFAULT false,
   epoch bigint NOT NULL DEFAULT 1 CHECK(epoch>0)
 );
 INSERT INTO public.pilot_policy DEFAULT VALUES;
 CREATE FUNCTION public.advance_pilot_epoch() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $rotate$
 BEGIN
   PERFORM pg_advisory_xact_lock(19642,2);
   NEW.epoch := OLD.epoch+1;
   RETURN NEW;
 END $rotate$;
 REVOKE ALL ON FUNCTION public.advance_pilot_epoch() FROM PUBLIC;
 CREATE TRIGGER advance_pilot_epoch BEFORE UPDATE ON public.pilot_policy
 FOR EACH ROW EXECUTE FUNCTION public.advance_pilot_epoch();
 ALTER TABLE public.oidc_login_transactions ADD COLUMN policy_epoch bigint;
 ALTER TABLE public.auth_sessions ADD COLUMN policy_epoch bigint, ADD COLUMN institution text;
 ALTER TABLE public.learner_profiles
   ADD COLUMN revision integer NOT NULL DEFAULT 0 CHECK(revision>=0),
   ADD COLUMN preferences jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(preferences)='object'),
   ADD COLUMN collection_revision integer NOT NULL DEFAULT 0 CHECK(collection_revision>=0),
   ADD COLUMN additional_email varchar(254),
   ADD COLUMN address_version integer NOT NULL DEFAULT 0,
   ADD COLUMN verified_at timestamptz,
   ADD COLUMN proof_hash text,
   ADD COLUMN proof_issued_at timestamptz,
   ADD COLUMN send_window timestamptz[] NOT NULL DEFAULT '{}',
   ADD COLUMN cycle_generation uuid,
   ADD COLUMN cycle_start timestamptz,
   ADD CONSTRAINT contact_proof_pair CHECK ((proof_hash IS NULL)=(proof_issued_at IS NULL)),
   ADD CONSTRAINT verified_destination CHECK (additional_email IS NOT NULL OR (verified_at IS NULL AND proof_hash IS NULL)),
   ADD CONSTRAINT cycle_start_pair CHECK ((cycle_start IS NULL)=(cycle_generation IS NULL));
 ALTER TABLE public.personal_learning_paths ADD COLUMN goal varchar(250),
   ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0);
 CREATE TABLE public.public_path_saves (
   user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
   path_id uuid NOT NULL REFERENCES public.curated_learning_paths(id) ON DELETE RESTRICT,
   created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(user_id,path_id)
 );
 CREATE TABLE public.path_operations (
   user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
   operation_id uuid NOT NULL, digest text NOT NULL, path_id uuid NOT NULL,
   PRIMARY KEY(user_id,operation_id)
 );
 CREATE TABLE public.notice_attempts (
   generation uuid NOT NULL, milestone smallint NOT NULL CHECK(milestone IN (30,7,2,1)),
   destination_key text NOT NULL, transport_key uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
   attempted_at timestamptz, closed_at timestamptz,
   PRIMARY KEY(generation,milestone,destination_key)
 );
 CREATE TABLE public.disposal_exclusions (
   generation uuid PRIMARY KEY, disposed_at timestamptz NOT NULL, expires_at timestamptz
 );
 REVOKE ALL ON public.pilot_policy,public.public_path_saves,public.path_operations,
 public.notice_attempts,public.disposal_exclusions FROM PUBLIC;
 `;
const step2 = `
  CREATE OR REPLACE FUNCTION public.cilogon_pilot_runtime_ready(target name)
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
          '{state_hash,browser_binding_hash,nonce,pkce_verifier,expires_at,policy_epoch,consumed_at}',
          '{state_hash,browser_binding_hash,nonce,pkce_verifier,expires_at,policy_epoch}', '{consumed_at}'),
        ('auth_sessions', '{}',
          '{id,user_id,token_hash,expires_at,idle_expires_at,last_seen_at,revoked_at,browser_binding_hash,policy_epoch,institution}',
          '{user_id,token_hash,expires_at,idle_expires_at,last_seen_at,browser_binding_hash,policy_epoch,institution}',
          '{last_seen_at,idle_expires_at,revoked_at}'),
        ('personal_learning_paths', '{SELECT,INSERT,DELETE}', '{}', '{}', '{title,description,goal,revision,updated_at}'),
        ('personal_path_items', '{SELECT,INSERT,DELETE}', '{}', '{}', '{}'),
        ('bookmarks', '{SELECT,INSERT,DELETE}', '{}', '{}', '{}'),
        ('site_feedback', '{INSERT}', '{}', '{}', '{}'),
        ('auth_challenges', '{}', '{}', '{}', '{}'),
        ('account_role_audit', '{}', '{}', '{}', '{}'),
        ('pilot_policy', '{SELECT}', '{}', '{}', '{}'),
        ('learner_profiles', '{}', '{user_id,display_name,email,topics,setup_completed_at,additional_email,address_version,verified_at,revision,preferences,collection_revision,cycle_start,cycle_generation,proof_hash,proof_issued_at,send_window}', '{user_id,email,cycle_start,cycle_generation}', '{display_name,email,setup_completed_at,additional_email,address_version,verified_at,revision,preferences,collection_revision,cycle_start,cycle_generation,proof_hash,proof_issued_at,send_window}'),
        ('public_path_saves', '{SELECT,INSERT,DELETE}', '{}', '{}', '{}'),
        ('path_operations', '{SELECT,INSERT}', '{}', '{}', '{}'),
        ('notice_attempts', '{}', '{}', '{}', '{}'),
        ('disposal_exclusions', '{}', '{}', '{}', '{}'),
        ('bug_reports', '{INSERT}', '{}', '{}', '{}'),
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
