import { DataSource } from 'typeorm';
import { EnablePgvector1788856392276 } from '../src/database/migrations/1788856392276-EnablePgvector';
import { CreateIngestionPersistence1788893479707 } from '../src/database/migrations/1788893479707-CreateIngestionPersistence';
import { CreateCuratedLearningPaths1789142400000 } from '../src/database/migrations/1789142400000-CreateCuratedLearningPaths';
import { CreateAuthenticationTables1790723644950 } from '../src/database/migrations/1790723644950-CreateAuthenticationTables';
import { CreateBookmarks1791487659372 } from '../src/database/migrations/1791487659372-CreateBookmarks';
import { AddEventDestinations1791532800000 } from '../src/database/migrations/1791532800000-AddEventDestinations';
import { CreateSiteFeedback1791561600000 } from '../src/database/migrations/1791561600000-CreateSiteFeedback';
import { CilogonPilot1793952000000 } from '../src/database/migrations/1793952000000-CilogonPilot';

const run = process.env.PILOT_TEST_MIGRATION === '1' ? describe : describe.skip;
const connection = {
  type: 'postgres',
  host: '127.0.0.1',
  port: Number(process.env.DB_PORT),
  database: 'cilogon_pilot_migration_test',
  username: 'postgres',
  password: 'local_pilot_owner',
} as const;
const baselineMigrations = [
  EnablePgvector1788856392276,
  CreateIngestionPersistence1788893479707,
  CreateCuratedLearningPaths1789142400000,
  CreateAuthenticationTables1790723644950,
  CreateBookmarks1791487659372,
  AddEventDestinations1791532800000,
  CreateSiteFeedback1791561600000,
];

run('release migration on the baseline schema', () => {
  const baseline = new DataSource({
    ...connection,
    migrations: baselineMigrations,
  });
  const release = new DataSource({
    ...connection,
    migrations: [CilogonPilot1793952000000],
  });

  beforeAll(async () => {
    if (!connection.port)
      throw new Error('Use the disposable migration fixture');
    await baseline.initialize();
    await baseline.runMigrations();
    await baseline.query(`
      WITH u AS (
        INSERT INTO public.users (email, username, password_hash, role)
        VALUES ('legacy@example.test', 'legacy', 'legacy-hash', 'MAINTAINER') RETURNING id
      ), s AS (
        INSERT INTO public.auth_sessions (user_id, token_hash, expires_at)
        SELECT id, 'legacy-session', now() + interval '1 day' FROM u
      ), c AS (
        INSERT INTO public.auth_challenges (user_id, purpose, code_hash, expires_at)
        SELECT id, 'LOGIN', 'legacy-challenge', now() + interval '1 day' FROM u
      )
      INSERT INTO public.personal_learning_paths (owner_user_id, title)
      SELECT id, 'Legacy Path' FROM u
    `);
  });
  afterAll(async () => {
    if (release.isInitialized) await release.destroy();
    if (baseline.isInitialized) await baseline.destroy();
  });

  it.each([
    "INSERT INTO public.migrations (timestamp, name) VALUES (1791955721334, 'CILogonUpdate1791955721334')",
    'CREATE TABLE public.auth_identities (sentinel integer)',
  ])('refuses unexpected prior CILogon markers', async (statement) => {
    const runner = baseline.createQueryRunner();
    await runner.startTransaction();
    try {
      await runner.query(statement);
      await expect(new CilogonPilot1793952000000().up(runner)).rejects.toThrow(
        'Unexpected pre-pilot schema',
      );
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('retains legacy rows and records the exact replacement ledger entry', async () => {
    await release.initialize();
    await expect(release.runMigrations()).resolves.toMatchObject([
      { name: 'CilogonPilot1793952000000', timestamp: 1793952000000 },
    ]);
    const rows: unknown = await release.query(`
      SELECT u.email, u.password_hash, u.role, s.idle_expires_at, c.code_hash, p.title
      FROM public.users u
        JOIN public.auth_sessions s ON s.user_id = u.id
        JOIN public.auth_challenges c ON c.user_id = u.id
        JOIN public.personal_learning_paths p ON p.owner_user_id = u.id
      WHERE s.token_hash = 'legacy-session'
    `);
    expect(rows).toEqual([
      {
        email: 'legacy@example.test',
        password_hash: 'legacy-hash',
        role: 'MAINTAINER',
        idle_expires_at: null,
        code_hash: 'legacy-challenge',
        title: 'Legacy Path',
      },
    ]);
    await expect(release.undoLastMigration()).rejects.toThrow(
      'rollback is flag-off',
    );
  });
});
