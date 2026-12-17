\set ON_ERROR_STOP on
-- Separate isolated control database; never restore this from the application backup.
BEGIN;
DO $$ BEGIN
  IF current_database()<>'pilot_control_test' THEN RAISE EXCEPTION 'Requires isolated control database'; END IF;
END $$;
REVOKE ALL ON DATABASE pilot_control_test FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE TABLE gates(
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  dispatch boolean NOT NULL DEFAULT false, disposal boolean NOT NULL DEFAULT false,
  available boolean NOT NULL DEFAULT false, inventory_complete boolean NOT NULL DEFAULT false,
  unresolved boolean NOT NULL DEFAULT true, revision bigint NOT NULL DEFAULT 1
);
INSERT INTO gates DEFAULT VALUES;
CREATE TABLE holds(
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  generation uuid NOT NULL, active boolean NOT NULL,
  reason text NOT NULL CHECK(reason IN ('review','incident','resolved')),
  operator name NOT NULL DEFAULT session_user, changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE backups(
  id uuid PRIMARY KEY, original timestamptz NOT NULL,
  parent uuid REFERENCES backups(id), affected uuid[] NOT NULL CHECK(array_position(affected,NULL) IS NULL)
);
CREATE TABLE exclusions(
  generation uuid PRIMARY KEY, expires timestamptz NOT NULL, confirmed boolean NOT NULL DEFAULT false
);
CREATE TABLE reviews(
  revision bigint NOT NULL, digest text NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'),
  operator name NOT NULL DEFAULT session_user, PRIMARY KEY(revision,digest,operator)
);
REVOKE ALL ON gates,holds,backups,exclusions,reviews FROM PUBLIC;
CREATE FUNCTION bump_review() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME='gates' THEN NEW.revision:=OLD.revision+1; RETURN NEW; END IF;
  UPDATE public.gates SET revision=revision+1;
  RETURN NULL;
END $$;
CREATE TRIGGER bump BEFORE UPDATE ON gates FOR EACH ROW EXECUTE FUNCTION bump_review();
CREATE TRIGGER hold_changed AFTER INSERT ON holds FOR EACH STATEMENT EXECUTE FUNCTION bump_review();
CREATE TRIGGER backup_changed AFTER INSERT OR UPDATE OR DELETE ON backups FOR EACH STATEMENT EXECUTE FUNCTION bump_review();
CREATE TRIGGER exclusion_changed AFTER INSERT OR UPDATE OR DELETE ON exclusions FOR EACH STATEMENT EXECUTE FUNCTION bump_review();
CREATE FUNCTION inherit_expiry() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.parent IS NOT NULL THEN
    SELECT original,affected INTO STRICT NEW.original,NEW.affected FROM public.backups WHERE id=NEW.parent;
  END IF;
  IF EXISTS(SELECT FROM public.exclusions WHERE generation=ANY(NEW.affected)) THEN
    RAISE EXCEPTION 'Resolve excluded or pending generations before registering a backup';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER copy_clock BEFORE INSERT ON backups FOR EACH ROW EXECUTE FUNCTION inherit_expiry();
CREATE FUNCTION review_order() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT EXISTS(SELECT FROM public.gates WHERE revision=NEW.revision AND inventory_complete
        AND NOT (unresolved OR dispatch OR disposal OR available) FOR SHARE)
    OR EXISTS(SELECT FROM public.exclusions WHERE NOT confirmed)
    OR (session_user='pilot_fernando' AND NOT EXISTS(
       SELECT FROM public.reviews WHERE revision=NEW.revision AND digest=NEW.digest AND operator='pilot_sdsc_ops'))
  THEN RAISE EXCEPTION 'Recovery review incomplete'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER review_sequence BEFORE INSERT ON reviews FOR EACH ROW EXECUTE FUNCTION review_order();
REVOKE ALL ON FUNCTION bump_review(), inherit_expiry(), review_order() FROM PUBLIC;
GRANT CONNECT ON DATABASE pilot_control_test TO pilot_fernando,pilot_sdsc_ops,pilot_notice_dispatch,pilot_account_disposal;
GRANT SELECT ON gates,holds TO pilot_fernando,pilot_sdsc_ops,pilot_notice_dispatch,pilot_account_disposal;
GRANT SELECT ON backups,exclusions,reviews TO pilot_fernando,pilot_sdsc_ops,pilot_account_disposal;
GRANT INSERT(generation,active,reason) ON holds TO pilot_fernando,pilot_sdsc_ops;
GRANT INSERT(revision,digest) ON reviews TO pilot_fernando,pilot_sdsc_ops;
GRANT INSERT ON backups TO pilot_sdsc_ops;
GRANT UPDATE(available,dispatch,disposal,inventory_complete,unresolved) ON gates TO pilot_sdsc_ops;
GRANT INSERT(generation,expires),UPDATE(confirmed) ON exclusions TO pilot_account_disposal;
COMMIT;
