import { createHmac } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  deadline,
  reminders,
  distinctContacts,
  exclusionExpiry,
} from './lifecycle';
import { reconcile, type Transport } from './reminders';

type Controls = {
  dispatch: boolean;
  disposal: boolean;
  available: boolean;
  hold: boolean;
  originals: number[] | null;
};
type Ports = {
  controls: (generation: string) => Promise<Controls>;
  reserve: (generation: string, expires: number) => Promise<boolean>;
  key: Buffer;
  transport: Transport;
};
type Cycle = {
  user_id: string;
  cycle_start: Date;
  email: string | null;
  additional_email: string | null;
  verified_at: Date | null;
  address_version: number;
};
type Entry = {
  milestone: number;
  destination_key: string;
  attempted_at: Date | null;
};

// One locked generation, no HTTP surface. Operators must supply independent,
// fail-closed controls and an idempotent transport. The web role lacks these privileges.
export async function evaluateCycle(
  db: PoolClient,
  generation: string,
  ports: Ports,
  clock = () => new Date(),
) {
  if (ports.key.length < 32 || !generation)
    throw new Error('Invalid worker configuration');
  await db.query('BEGIN');
  try {
    const result = await locked(db, generation, ports, clock);
    await db.query('COMMIT');
    return result;
  } catch {
    await db.query('ROLLBACK');
    throw new Error('Lifecycle reconciliation required');
  }
}
async function locked(
  db: PoolClient,
  generation: string,
  ports: Ports,
  clock: () => Date,
) {
  const stats = { attempted: 0, rejected: 0, held: 0, disposed: 0 };
  const hold = () => ({ ...stats, held: 1 });
  const identity = await db.query<{ issuer: string; subject: string }>(
    `SELECT issuer,subject FROM auth_identities i JOIN learner_profiles p USING(user_id) WHERE p.cycle_generation=$1`,
    [generation],
  );
  if (identity.rows.length !== 1) return hold();
  const { issuer, subject } = identity.rows[0]!;
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    JSON.stringify([issuer, subject]),
  ]);
  const { rows } = await db.query<Cycle>(
    `SELECT p.user_id,p.cycle_start,p.email,p.additional_email,p.address_version,p.verified_at
 FROM learner_profiles p JOIN users u ON u.id=p.user_id JOIN auth_identities i ON i.user_id=u.id
 WHERE p.cycle_generation=$1 AND i.issuer=$2 AND i.subject=$3 AND u.role='LEARNER' FOR UPDATE OF p,u`,
    [generation, issuer, subject],
  );
  const cycle = rows[0];
  if (rows.length !== 1 || !cycle?.cycle_start) return hold();
  const now = clock().getTime();
  const due = deadline(cycle.cycle_start);
  const dates = reminders(cycle.cycle_start);
  const addresses = distinctContacts(
    cycle.email,
    cycle.additional_email,
    !!cycle.verified_at,
  );
  const controls = await ports.controls(generation);
  if (
    !addresses.length ||
    controls.available !== true ||
    controls.hold !== false ||
    !Number.isFinite(now)
  )
    return hold();
  const context = {
    db,
    generation,
    ports,
    clock,
    stats,
    hold,
    issuer,
    subject,
    cycle,
    now,
    due,
    dates,
    addresses,
    controls,
  };
  return now >= due.getTime() ? dispose(context) : dispatch(context);
}
const milestones = [30, 7, 2, 1];
interface Batch {
  db: PoolClient;
  generation: string;
  ports: Ports;
  clock: () => Date;
  stats: Stats;
  hold: () => Stats;
  issuer: string;
  subject: string;
  cycle: Cycle;
  now: number;
  due: Date;
  dates: Date[];
  addresses: string[];
  controls: Controls;
}
interface Stats {
  attempted: number;
  rejected: number;
  held: number;
  disposed: number;
}
async function dispose({
  db,
  generation,
  ports,
  stats,
  hold,
  issuer,
  subject,
  cycle,
  now,
  dates,
  controls,
}: Batch) {
  const expiry = exclusionExpiry(now, controls.originals);
  if (!expiry || controls.disposal !== true) return hold();
  const attempts = await db.query<Entry>(
    'SELECT milestone,destination_key,attempted_at FROM notice_attempts WHERE generation=$1 AND closed_at IS NULL',
    [generation],
  );
  for (const [index, milestone] of milestones.entries()) {
    const records = attempts.rows.filter((row) => row.milestone === milestone);
    if (
      !records.length ||
      records.some(
        (r) =>
          !r.attempted_at ||
          r.attempted_at < dates.at(index)! ||
          r.attempted_at.getTime() >= dates.at(index)!.getTime() + 86400000,
      )
    )
      return hold();
  }
  if (!(await ports.reserve(generation, expiry))) return hold();
  const final = await ports.controls(generation);
  if (
    final.disposal !== true ||
    final.hold !== false ||
    final.available !== true ||
    exclusionExpiry(now, final.originals) !== expiry
  )
    return hold();
  await db.query(
    'INSERT INTO disposal_exclusions(generation,disposed_at,expires_at) VALUES($1,$2,$3)',
    [generation, new Date(now), new Date(expiry)],
  );
  await closeHistory(db, generation, new Date(now));
  const removed = await db.query(
    'DELETE FROM auth_identities WHERE user_id=$1 AND issuer=$2 AND subject=$3',
    [cycle.user_id, issuer, subject],
  );
  const owner = await db.query(
    `DELETE FROM users WHERE id=$1 AND role='LEARNER' AND EXISTS (SELECT 1 FROM learner_profiles WHERE user_id=$1 AND cycle_generation=$2)`,
    [cycle.user_id, generation],
  );
  if (removed.rowCount !== 1 || owner.rowCount !== 1)
    throw new Error('Ownership changed');
  return { ...stats, disposed: 1 };
}
function canDispatch(latest: Controls, at: Date, start: Date) {
  return (
    latest.dispatch === true &&
    latest.available === true &&
    latest.hold === false &&
    at >= start &&
    at.getTime() < start.getTime() + 86400000
  );
}
async function dispatch({
  db,
  generation,
  ports,
  clock,
  stats,
  hold,
  cycle,
  now,
  due,
  dates,
  addresses,
  controls,
}: Batch) {
  const key = (...parts: unknown[]) =>
    createHmac('sha256', ports.key)
      .update(JSON.stringify([generation, ...parts]))
      .digest('hex');
  const index = dates.findIndex(
    (date) => now >= date.getTime() && now < date.getTime() + 86400000,
  );
  if (index < 0 || controls.dispatch !== true) return stats;
  const milestone = milestones.at(index);
  for (const address of addresses) {
    const destination = key(
      milestone,
      address.toLowerCase(),
      address === cycle.email ? 0 : cycle.address_version,
    );
    await db.query(
      `INSERT INTO notice_attempts(generation,milestone,destination_key) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
      [generation, milestone, destination],
    );
  }
  for (const address of addresses) {
    const destination = key(
      milestone,
      address.toLowerCase(),
      address === cycle.email ? 0 : cycle.address_version,
    );
    const opaque = key('transport', destination);
    const entry = await db.query<Entry>(
      `SELECT attempted_at FROM notice_attempts WHERE generation=$1 AND destination_key=$2`,
      [generation, destination],
    );
    if (entry.rows[0]?.attempted_at) continue;
    const latest = await ports.controls(generation);
    const at = clock();
    if (!canDispatch(latest, at, dates.at(index)!)) return hold();
    const proof = await reconcile(ports.transport, opaque, address, due).catch(
      () => 'unknown',
    );
    if (!['accepted', 'dispatched', 'rejected'].includes(proof)) {
      stats.held++;
      continue;
    }
    await db.query(
      'UPDATE notice_attempts SET attempted_at=$3 WHERE generation=$1 AND destination_key=$2',
      [generation, destination, at],
    );
    stats.attempted++;
    if (proof === 'rejected') stats.rejected++;
  }
  return stats;
}

export async function closeHistory(
  db: PoolClient,
  generation: string,
  closed: Date,
) {
  await db.query(
    `UPDATE notice_attempts SET closed_at=$2,destination_key=gen_random_uuid()::text,transport_key=gen_random_uuid()
 WHERE generation=$1 AND closed_at IS NULL`,
    [generation, closed],
  );
}
export async function maintainHistory(db: PoolClient) {
  await db.query(
    `DELETE FROM notice_attempts WHERE closed_at<=clock_timestamp()-interval '720 hours'`,
  );
}
