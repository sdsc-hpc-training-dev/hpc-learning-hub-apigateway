\set ON_ERROR_STOP on
-- The consolidated pilot grant transaction must have run first.
SELECT public.cilogon_pilot_runtime_ready(:'runtime_role') AS valid \gset
\if :valid
\echo 'Profile privileges verified'
\else
DO $$ BEGIN RAISE EXCEPTION 'Invalid pilot runtime privileges'; END $$;
\endif
