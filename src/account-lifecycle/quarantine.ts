import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { canRestore } from './recovery';

type Evidence = { revision: string; digest: string };
type Backup = {
  original: Date;
  affected: string[];
  revision: string;
  blocked: boolean;
  excluded: string[];
};
type Owner = {
  cycle_generation: string;
  revision: number;
  collection_revision: number;
};
async function owners(db: PoolClient) {
  const { rows } = await db.query<Owner>(
    'SELECT cycle_generation,revision,collection_revision FROM public.learner_profiles ORDER BY cycle_generation',
  );
  if (rows.some((row) => !row.cycle_generation))
    throw new Error('Unresolved generation');
  return rows;
}

// An authoritative post-backup inventory must be reconciled in isolation.
// Reject drift instead of overwriting a newer generation, profile or collection.
export async function inspectRestore(
  db: PoolClient,
  independent: PoolClient,
  backup: string,
  latest: Owner[],
  now: Date,
): Promise<Evidence> {
  const { rows } = await independent.query<Backup>(
    `SELECT original,affected,revision,NOT inventory_complete OR unresolved OR dispatch OR disposal OR available
       OR EXISTS (SELECT FROM public.exclusions WHERE NOT confirmed) AS blocked,
       ARRAY(SELECT generation::text FROM public.exclusions ORDER BY generation) AS excluded
       FROM public.backups CROSS JOIN public.gates WHERE id=$1 AND singleton AND current_database()='pilot_control_test'`,
    [backup],
  );
  const point = rows[0];
  if (!point || point.blocked)
    throw new Error('Recovery inventory unavailable');
  const state = await db.query<{ quarantined: boolean }>(
    `SELECT current_database()='pilot_restore_test' AND NOT enabled
      AND NOT EXISTS(SELECT FROM public.auth_sessions WHERE revoked_at IS NULL)
      AND NOT EXISTS(SELECT FROM public.oidc_login_transactions)
      AND NOT EXISTS(SELECT FROM public.learner_profiles WHERE proof_hash IS NOT NULL)
      AND NOT EXISTS(SELECT FROM public.notice_attempts WHERE closed_at<=$1::timestamptz-interval '720 hours')
      AS quarantined FROM public.pilot_policy WHERE singleton`,
    [now],
  );
  if (!state.rows[0]?.quarantined) throw new Error('Restore not fenced');
  const current = await owners(db);
  const affected = new Set(point.affected);
  if (
    affected.size !== point.affected.length ||
    current.length !== affected.size ||
    current.some((row) => !affected.has(row.cycle_generation))
  )
    throw new Error('Restore inventory mismatch');
  if (
    !canRestore(
      now.getTime(),
      [point.original.getTime()],
      current.map((r) => r.cycle_generation),
      new Set(point.excluded),
    )
  )
    throw new Error('Expired or excluded recovery point');
  const inventory = (items: Owner[]) =>
    JSON.stringify(
      items.map((row) => [
        row.cycle_generation,
        row.revision,
        row.collection_revision,
      ]),
    );
  if (inventory(current) !== inventory(latest))
    throw new Error('Newer work not reconciled');
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        backup,
        point.revision,
        point.original,
        inventory(current),
      ]),
    )
    .digest('hex');
  return { digest, revision: point.revision };
}

// Approval records are not reusable permission: verify the restore again at decision time.
export async function reviewComplete(
  restore: PoolClient,
  db: PoolClient,
  backup: string,
  latest: Owner[],
  now: Date,
) {
  const evidence = await inspectRestore(restore, db, backup, latest, now);
  const { rows } = await db.query<{ accepted: boolean }>(
    `SELECT count(DISTINCT operator)=2 AS accepted FROM public.reviews JOIN public.gates USING(revision)
       WHERE revision=$1 AND digest=$2 AND operator IN ('pilot_fernando','pilot_sdsc_ops')
       AND current_database()='pilot_control_test'`,
    [evidence.revision, evidence.digest],
  );
  return rows[0]?.accepted === true;
}

export async function quarantine(db: PoolClient, now: Date) {
  await db.query('BEGIN');
  try {
    const { rows } = await db.query<{ safe: boolean }>(
      "SELECT current_database()='pilot_restore_test' AS safe",
    );
    if (!rows[0]?.safe) throw new Error('Requires isolated restore');
    await db.query(
      'UPDATE public.pilot_policy SET enabled=false WHERE singleton',
    );
    await db.query(
      'UPDATE public.auth_sessions SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL',
    );
    await db.query('DELETE FROM public.oidc_login_transactions');
    await db.query(
      'UPDATE public.learner_profiles SET proof_hash=NULL,proof_issued_at=NULL WHERE proof_hash IS NOT NULL',
    );
    await db.query(
      "DELETE FROM public.notice_attempts WHERE closed_at<=$1::timestamptz-interval '720 hours'",
      [now],
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
