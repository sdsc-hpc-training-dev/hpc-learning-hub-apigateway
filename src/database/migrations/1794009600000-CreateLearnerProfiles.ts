import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateLearnerProfiles1794009600000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE public.learner_profiles (
        user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
        display_name varchar(80) CHECK (
          display_name IS NULL OR length(btrim(display_name)) > 0
        ),
        email varchar(254),
        topics text[] NOT NULL DEFAULT '{}'
          CHECK (array_position(topics, NULL) IS NULL AND topics <@ ARRAY[
            'hpc-basics', 'batch-jobs', 'gpu-computing', 'containers',
            'data-management', 'machine-learning'
          ]::text[]),
        setup_completed_at timestamptz
      );
      REVOKE ALL ON public.learner_profiles FROM PUBLIC;
    `);
  }

  down(): Promise<void> {
    return Promise.reject(
      new Error(
        'Learner profiles must not be dropped as part of an application rollback',
      ),
    );
  }
}
