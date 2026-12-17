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
export type Ports = {
  controls: (generation: string) => Promise<Controls>;
  confirm: (generation: string) => Promise<void>;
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
  recipient_count: number | null;
  outcome: string | null;
};

// One locked generation, no HTTP surface. Operators must supply independent,
// fail-closed controls and an idempotent transport. The web role lacks these privileges.
export async function evaluateCycle(
  db: PoolClient,
  generation: string,
  ports: Ports,
  clock = () => new Date(),
  job?: 'dispatch' | 'disposal',
) {
  if (ports.key.length < 32 || !generation)
    throw new Error('Invalid worker configuration');
  // Use a dedicated checked-out connection. Only a session lock spans I/O;
  // sign-in and address changes take its transaction-scoped counterpart.
  const owner = await db.query<{ user_id: string }>(
    'SELECT user_id FROM public.learner_profiles WHERE cycle_generation=$1',
    [generation],
  );
  const id = owner.rows[0]?.user_id;
  if (!id)
    return { missed: 0, attempted: 0, rejected: 0, held: 1, disposed: 0 };
  await db.query('SELECT pg_advisory_lock(hashtextextended($1, 1))', [id]);
  try {
    return await locked(db, generation, ports, clock, job);
  } catch {
    throw new Error('Lifecycle reconciliation required');
  } finally {
    await db.query('SELECT pg_advisory_unlock(hashtextextended($1, 1))', [id]);
  }
}
async function locked(
  db: PoolClient,
  generation: string,
  ports: Ports,
  clock: () => Date,
  job?: 'dispatch' | 'disposal',
) {
  const stats = { missed: 0, attempted: 0, rejected: 0, held: 0, disposed: 0 };
  const hold = () => ({ ...stats, held: 1 });
  const { rows } = await db.query<Cycle>(
    job === 'disposal'
      ? `SELECT p.user_id,p.cycle_start FROM learner_profiles p JOIN users u ON u.id=p.user_id
      WHERE p.cycle_generation=$1 AND u.role='LEARNER'`
      : `SELECT p.user_id,p.cycle_start,p.email,p.additional_email,p.address_version,p.verified_at
 FROM learner_profiles p JOIN users u ON u.id=p.user_id
 WHERE p.cycle_generation=$1 AND u.role='LEARNER'`,
    [generation],
  );
  const cycle = rows[0];
  if (rows.length !== 1 || !cycle?.cycle_start) return hold();
  const now = clock().getTime();
  const due = deadline(cycle.cycle_start);
  const dates = reminders(cycle.cycle_start);
  const addresses =
    job === 'disposal'
      ? []
      : distinctContacts(
          cycle.email,
          cycle.additional_email,
          !!cycle.verified_at,
        );
  const controls = await ports.controls(generation);
  if (
    (job !== 'disposal' && !addresses.length) ||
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
  cycle: Cycle;
  now: number;
  due: Date;
  dates: Date[];
  addresses: string[];
  controls: Controls;
}
interface Stats {
  missed: number;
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
  cycle,
  now,
  dates,
  controls,
}: Batch) {
  const expiry = exclusionExpiry(now, controls.originals);
  if (!expiry || controls.disposal !== true) return hold();
  const attempts = await db.query<Entry>(
    'SELECT milestone,destination_key,attempted_at,recipient_count,outcome FROM notice_attempts WHERE generation=$1 AND closed_at IS NULL',
    [generation],
  );
  for (const [index, milestone] of milestones.entries()) {
    const records = attempts.rows.filter((row) => row.milestone === milestone);
    if (
      !records.length ||
      records.some(
        (r) =>
          r.recipient_count !== records.length ||
          !r.outcome ||
          r.outcome === 'unknown' ||
          !r.attempted_at ||
          r.attempted_at < dates.at(index)! ||
          r.attempted_at.getTime() >= dates.at(index)!.getTime() + 86400000,
      )
    )
      return { ...hold(), missed: 1 };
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
  return commitDisposal(db, generation, cycle.user_id, now, expiry, stats);
}

async function commitDisposal(
  db: PoolClient,
  generation: string,
  ownerId: string,
  now: number,
  expiry: number,
  stats: Stats,
) {
  const { rows } = await db.query<{ disposed: boolean }>(
    'SELECT public.dispose_due($1,$2,$3,$4) disposed',
    [generation, ownerId, new Date(now), new Date(expiry)],
  );
  if (!rows[0]?.disposed) throw new Error('Disposal not confirmed');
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
async function obligations(
  db: PoolClient,
  generation: string,
  milestone: number,
  destinations: string[],
) {
  // The entire recipient set is durable before the first network call.
  await db.query(
    `INSERT INTO notice_attempts(generation,milestone,destination_key,recipient_count)
      SELECT $1,$2,d,$4 FROM unnest($3::text[]) d
      WHERE NOT EXISTS(SELECT FROM notice_attempts WHERE generation=$1 AND milestone=$2)
      ON CONFLICT DO NOTHING`,
    [generation, milestone, destinations, destinations.length],
  );
  const { rows } = await db.query<Entry>(
    `SELECT destination_key,attempted_at,recipient_count,outcome FROM notice_attempts
       WHERE generation=$1 AND milestone=$2 AND closed_at IS NULL`,
    [generation, milestone],
  );
  return rows;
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
  const destinations = addresses.map((address) =>
    key(
      milestone,
      address.toLowerCase(),
      address === cycle.email ? 0 : cycle.address_version,
    ),
  );
  const rows = await obligations(db, generation, milestone!, destinations);
  const permitted = async () =>
    canDispatch(await ports.controls(generation), clock(), dates.at(index)!);
  for (const [position, address] of addresses.entries()) {
    const destination = destinations.at(position);
    const entry = rows.find((row) => row.destination_key === destination);
    if (!entry || entry.recipient_count !== rows.length) {
      stats.held++;
      continue;
    }
    if (entry.attempted_at) continue;
    if (!(await permitted())) return hold();
    const at = clock();
    const proof = await reconcile(
      ports.transport,
      key('transport', destination),
      address,
      due,
      permitted,
    ).catch(() => 'unknown' as const);
    const result = await db.query(
      `UPDATE notice_attempts SET attempted_at=$3,outcome=$4
       WHERE generation=$1 AND destination_key=$2 AND closed_at IS NULL AND attempted_at IS NULL
       AND EXISTS(SELECT 1 FROM learner_profiles WHERE cycle_generation=$1 AND user_id=$5)`,
      [
        generation,
        destination,
        proof === 'unknown' ? null : at,
        proof,
        cycle.user_id,
      ],
    );
    if (result.rowCount !== 1 || proof === 'unknown') {
      stats.held++;
      continue;
    }
    stats.attempted++;
    if (proof === 'rejected') stats.rejected++;
  }
  return stats;
}

export async function maintainHistory(db: PoolClient) {
  await db.query(
    `DELETE FROM notice_attempts WHERE closed_at<=clock_timestamp()-interval '720 hours'`,
  );
}
