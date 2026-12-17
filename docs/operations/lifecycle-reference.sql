\set ON_ERROR_STOP on
-- Test-only independent reference. The reader cannot mutate this source.
BEGIN;
DO $$ BEGIN
  IF current_database()<>'pilot_latest_test' THEN RAISE EXCEPTION 'Requires isolated latest-state database'; END IF;
END $$;
REVOKE ALL ON DATABASE pilot_latest_test FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE pilot_latest_test TO pilot_reference_reader;
GRANT USAGE ON SCHEMA public TO pilot_reference_reader;
GRANT SELECT ON users,auth_identities,account_role_audit,bookmarks,
  personal_learning_paths,personal_path_items,public_path_saves,path_operations,
  disposal_exclusions,site_feedback,bug_reports,curated_learning_paths,curated_path_items,
  learner_profiles,notice_attempts,catalog_snapshots TO pilot_reference_reader;
COMMIT;
