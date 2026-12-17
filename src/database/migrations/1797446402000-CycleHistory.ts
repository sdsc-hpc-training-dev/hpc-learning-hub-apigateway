import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CycleHistory1797446402000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    if (!runner.isTransactionActive)
      throw new Error('Use a transactional migration');
    await runner.query(`
 DO $check$
 BEGIN
 IF (SELECT name FROM public.migrations ORDER BY id DESC LIMIT 1) IS DISTINCT FROM 'MaterialTopic1797446401000'
 OR (SELECT count(*) FROM public.migrations) <> 12
 THEN RAISE EXCEPTION 'Unsupported cycle history predecessor'; END IF;
 END $check$;
 CREATE UNIQUE INDEX learner_cycle_generation ON public.learner_profiles(cycle_generation) WHERE cycle_generation IS NOT NULL;
 CREATE INDEX learner_cycle_due ON public.learner_profiles(cycle_start) WHERE cycle_start IS NOT NULL;
 CREATE FUNCTION public.close_notice_cycle() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $close$
 BEGIN
   UPDATE public.notice_attempts SET closed_at=clock_timestamp(), destination_key=gen_random_uuid()::text, transport_key=gen_random_uuid()
   WHERE generation=OLD.cycle_generation AND closed_at IS NULL;
   RETURN NEW;
 END $close$;
 REVOKE ALL ON FUNCTION public.close_notice_cycle() FROM PUBLIC;
 CREATE TRIGGER close_notice_cycle AFTER UPDATE OF cycle_generation ON public.learner_profiles
 FOR EACH ROW WHEN (OLD.cycle_generation IS DISTINCT FROM NEW.cycle_generation)
 EXECUTE FUNCTION public.close_notice_cycle();
`);
  }
  down(): Promise<never> {
    return Promise.reject(new Error('Preserve notification history'));
  }
}
