import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ancestry, inventory } from './recovery-inventory';
import { canRestore } from './recovery';

type Evidence = { revision: string; digest: string };
// An authoritative post-backup inventory must be reconciled in isolation.
// Reject drift instead of overwriting a newer generation, profile or collection.
export async function inspectRestore(
  db: PoolClient,
  independent: PoolClient,
  backup: string,
  latest: PoolClient,
  now: Date,
): Promise<Evidence> {
  const { point, lineage } = await ancestry(independent, backup);
  const current = await inventory(db, now);
  const affected = new Set(point.affected);
  if (
    affected.size !== point.affected.length ||
    current.generations.length !== affected.size ||
    current.generations.some((g) => !affected.has(g))
  )
    throw new Error('Restore inventory mismatch');
  if (
    !canRestore(
      now.getTime(),
      [point.original.getTime()],
      current.generations,
      new Set(point.excluded),
    )
  )
    throw new Error('Expired or excluded recovery point');
  const authoritative = await inventory(latest, now, true);
  if (current.digest !== authoritative.digest)
    throw new Error('Newer work not reconciled');
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        backup,
        point.revision,
        point.original,
        lineage,
        current.digest,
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
  latest: PoolClient,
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
    await db.query('DELETE FROM public.auth_challenges');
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
