import type { MigrationInterface, QueryRunner } from 'typeorm';

export class NoticeEvidence1797446403000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    if (!runner.isTransactionActive)
      throw new Error('Use a transactional migration');
    await runner.query(`
      DO $guard$
      BEGIN
        IF (SELECT name FROM public.migrations ORDER BY id DESC LIMIT 1) IS DISTINCT FROM 'CycleHistory1797446402000'
           OR (SELECT count(*) FROM public.migrations) <> 13
        THEN RAISE EXCEPTION 'Unsupported notice evidence predecessor'; END IF;
      END $guard$;
      -- Legacy attempts without a proven outcome must stay on review hold.
      ALTER TABLE public.notice_attempts
        ADD COLUMN recipient_count smallint CHECK (recipient_count IN (1,2)),
        ADD COLUMN outcome text CHECK (outcome IN ('accepted','dispatched','rejected','unknown')),
        ADD CONSTRAINT proven_notice_time CHECK (outcome IS NULL OR
          ((outcome <> 'unknown') = (attempted_at IS NOT NULL)));
      CREATE INDEX notice_history_cleanup ON public.notice_attempts(closed_at) WHERE closed_at IS NOT NULL;
    `);
    await runner.query(disposeDue);
  }
  down(): Promise<never> {
    return Promise.reject(new Error('Preserve existing attempt evidence'));
  }
}

const disposeDue = `
CREATE FUNCTION public.dispose_due(g uuid, owner_id uuid, at_time timestamptz, expiry timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $body$
DECLARE due timestamptz;
BEGIN
  SELECT p.cycle_start + interval '1 year' INTO due
    FROM public.learner_profiles p JOIN public.users u ON u.id=p.user_id
    WHERE p.user_id=owner_id AND p.cycle_generation=g AND u.role='LEARNER' FOR UPDATE OF u,p;
  IF due IS NULL OR at_time IS NULL OR at_time<due OR at_time>clock_timestamp() OR expiry IS NULL OR expiry<at_time+interval '720 hours'
    OR EXISTS (
      SELECT FROM unnest(ARRAY[30,7,2,1]) m
      LEFT JOIN public.notice_attempts a ON a.generation=g AND a.milestone=m AND a.closed_at IS NULL
      GROUP BY m HAVING count(*)<>min(recipient_count) OR count(*)<>max(recipient_count)
        OR count(*) FILTER (WHERE a.outcome IN ('accepted','rejected','dispatched')
          AND attempted_at>=due-m*interval '24 hours'
          AND attempted_at<due-(m-1)*interval '24 hours' AND recipient_count IS NOT NULL)<>count(*)
    ) THEN RAISE EXCEPTION 'Disposal evidence incomplete'; END IF;
  INSERT INTO public.disposal_exclusions(generation,disposed_at,expires_at) VALUES(g,at_time,expiry);
  UPDATE public.notice_attempts SET closed_at=at_time,destination_key=gen_random_uuid()::text,transport_key=gen_random_uuid()
    WHERE generation=g AND closed_at IS NULL;
  DELETE FROM public.auth_identities WHERE user_id=owner_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing identity'; END IF;
  DELETE FROM public.users WHERE id=owner_id AND role='LEARNER';
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing learner'; END IF;
  RETURN TRUE;
END $body$;
REVOKE ALL ON FUNCTION public.dispose_due(uuid,uuid,timestamptz,timestamptz) FROM PUBLIC;
`;
