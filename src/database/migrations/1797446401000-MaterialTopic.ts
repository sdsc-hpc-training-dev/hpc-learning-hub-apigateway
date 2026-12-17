import type { MigrationInterface, QueryRunner } from 'typeorm';

export class MaterialTopic1797446401000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive)
      throw new Error('Use a transactional migration');
    await runner.query(`
 DO $check$
 BEGIN
 IF (SELECT name FROM public.migrations ORDER BY id DESC LIMIT 1) IS DISTINCT FROM 'PrivateLearning1797446400000'
 OR (SELECT count(*) FROM public.migrations) <> 11
 THEN RAISE EXCEPTION 'Unsupported material topic predecessor'; END IF;
 END $check$;
 ALTER TABLE public.training_materials ADD COLUMN icon_key text
 CONSTRAINT training_materials_icon_key CHECK (icon_key IN ('notebooks','batch','containers','visualization','gpu','python','linux','parallel','performance','ai','biology','security','data','workflow','cloud','programming','opportunities','education','events','basics','general'));
 `);
  }
  down(): Promise<never> {
    return Promise.reject(
      new Error('Preserve material assignments; roll back the reader instead'),
    );
  }
}
