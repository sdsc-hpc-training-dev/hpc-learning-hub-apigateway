\set ON_ERROR_STOP on
-- Isolated rehearsal only. Precreate two empty, unprivileged login roles.
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'cilogon_pilot_test' OR
     (SELECT count(*) FROM pg_roles WHERE rolname IN ('pilot_notice_dispatch','pilot_account_disposal')
      AND rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolreplication OR rolcreaterole OR rolcreatedb)) <> 2
  THEN RAISE EXCEPTION 'Requires isolated workers'; END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.dispose_due(uuid,uuid,timestamptz,timestamptz) TO pilot_account_disposal;
GRANT USAGE ON SCHEMA public TO pilot_account_disposal,pilot_notice_dispatch;
GRANT SELECT(user_id,cycle_start,cycle_generation) ON public.learner_profiles TO pilot_account_disposal,pilot_notice_dispatch;
GRANT SELECT(id,role) ON public.users TO pilot_account_disposal,pilot_notice_dispatch;
GRANT SELECT(email,additional_email,address_version,verified_at) ON public.learner_profiles TO pilot_notice_dispatch;
GRANT SELECT(generation,destination_key,attempted_at,recipient_count,closed_at,milestone,outcome)
  ON public.notice_attempts TO pilot_account_disposal,pilot_notice_dispatch;
GRANT INSERT(generation,destination_key,recipient_count,milestone), UPDATE(attempted_at,outcome)
  ON public.notice_attempts TO pilot_notice_dispatch;
COMMIT;
