\set ON_ERROR_STOP on
BEGIN;
GRANT SELECT (user_id, display_name, email, topics, setup_completed_at),
  INSERT (user_id, display_name, email, topics, setup_completed_at),
  UPDATE (display_name, email, topics, setup_completed_at)
  ON public.learner_profiles TO :"runtime_role";
COMMIT;
