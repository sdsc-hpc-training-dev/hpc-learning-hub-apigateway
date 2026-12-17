import type { PoolClient } from 'pg';

// Never return profile, answer, notice, submission or identity values to the reviewer.
// Canonicalize JSON in PostgreSQL in one snapshot. Ordering includes duplicates.
const protectedTables = [
  'users',
  'auth_identities',
  'account_role_audit',
  'bookmarks',
  'personal_learning_paths',
  'personal_path_items',
  'public_path_saves',
  'path_operations',
  'disposal_exclusions',
  'site_feedback',
  'bug_reports',
  'curated_learning_paths',
  'curated_path_items',
] as const;

const inputs = [
  ...protectedTables.map(
    (table) =>
      `SELECT '${table}' AS source, to_jsonb(t) AS data FROM public.${table} t`,
  ),
  // Quarantine deliberately removes proofs, expires old history and revokes all sessions.
  `SELECT 'learner_profiles',to_jsonb(t)-'proof_hash'-'proof_issued_at' FROM public.learner_profiles t`,
  `SELECT 'notice_attempts',to_jsonb(t) FROM public.notice_attempts t
   WHERE closed_at IS NULL OR closed_at > $1::timestamptz - interval '720 hours'`,
  `SELECT 'catalog_snapshots', jsonb_build_array(id,object_sha256) FROM public.catalog_snapshots WHERE status='ACTIVE'`,
].join(' UNION ALL ');

type Inventory = {
  digest: string;
  generations: string[];
  fenced: boolean;
  valid: boolean;
};
export async function inventory(
  client: PoolClient,
  now: Date,
  reference = false,
) {
  await client.query(
    'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
  );
  try {
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const { rows } = await client.query<Inventory>(
      `WITH contents AS (${inputs}), hashed AS (
        SELECT sha256(convert_to(jsonb_build_array(source,data)::text,'UTF8')) AS h FROM contents
      )
      SELECT (SELECT encode(sha256(COALESCE(string_agg(h,''::bytea ORDER BY h),''::bytea)),'hex') FROM hashed) AS digest,
        ARRAY(SELECT cycle_generation::text FROM public.learner_profiles ORDER BY cycle_generation) AS generations,
        (CASE WHEN $2::boolean THEN current_database()='pilot_latest_test' AND session_user='pilot_reference_reader'
            ELSE current_database()='pilot_restore_test' END) AS valid,
        ${
          reference
            ? 'TRUE AS fenced'
            : `NOT enabled AND NOT EXISTS(SELECT FROM public.auth_sessions WHERE revoked_at IS NULL)
        AND NOT EXISTS(SELECT FROM public.oidc_login_transactions)
        AND NOT EXISTS(SELECT FROM public.auth_challenges)
        AND NOT EXISTS(SELECT FROM public.learner_profiles WHERE proof_hash IS NOT NULL OR proof_issued_at IS NOT NULL)
        AND NOT EXISTS(SELECT FROM public.notice_attempts WHERE closed_at<=$1::timestamptz-interval '720 hours')
        AS fenced FROM public.pilot_policy WHERE singleton`
        }`,
      [now, reference],
    );
    const data = rows[0];
    if (!data?.valid || data.generations.some((g) => !g))
      throw new Error('Unverified recovery inventory');
    if (!reference && !data.fenced) throw new Error('Restore not fenced');
    return data;
  } finally {
    await client.query('ROLLBACK');
  }
}

type Backup = {
  id: string;
  original: Date;
  parents: string[];
  affected: string[];
  root_copy: boolean;
  revision: string;
  blocked: boolean;
  excluded: string[];
};

export async function ancestry(db: PoolClient, backup: string) {
  const { rows } = await db.query<Backup>(
    `WITH RECURSIVE lineage AS (
        SELECT * FROM public.backups WHERE id=$1
        UNION SELECT b.* FROM public.backups b JOIN lineage l ON b.id=ANY(l.parents)
      )
      SELECT lineage.*,revision,NOT inventory_complete OR unresolved OR dispatch OR disposal OR available
       OR EXISTS (SELECT FROM public.exclusions WHERE NOT confirmed) AS blocked,
       ARRAY(SELECT generation::text FROM public.exclusions ORDER BY generation) AS excluded
       FROM lineage CROSS JOIN public.gates WHERE singleton AND current_database()='pilot_control_test'
       ORDER BY id`,
    [backup],
  );
  const first = rows[0];
  if (!first || first.blocked)
    throw new Error('Recovery inventory unavailable');
  if (rows.filter((row) => row.root_copy).length !== 1)
    throw new Error('Mixed or missing recovery origin');
  const verified = new Set<string>();
  const pending = new Set(rows);
  while (pending.size) {
    const before = pending.size;
    for (const row of pending) {
      if (
        row.original.getTime() !== first.original.getTime() ||
        JSON.stringify(row.affected) !== JSON.stringify(first.affected)
      )
        throw new Error('Inconsistent recovery lineage');
      if (row.parents.every((id) => verified.has(id))) {
        verified.add(row.id);
        pending.delete(row);
      }
    }
    if (before === pending.size)
      throw new Error('Incomplete or cyclic recovery lineage');
  }
  return { point: first, lineage: rows.map((row) => [row.id, row.parents]) };
}
