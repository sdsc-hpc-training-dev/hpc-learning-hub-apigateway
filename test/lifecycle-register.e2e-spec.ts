import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { register, purgeExclusions } from '../src/account-lifecycle/register';
import {
  quarantine,
  inspectRestore,
  reviewComplete,
} from '../src/account-lifecycle/quarantine';

const run = process.env.PILOT_CONTROL_TEST === '1' ? describe : describe.skip;
const day = 86400000;
const time = (days: number) => new Date(Date.UTC(2024, 0, 1) + days * day);
const backup = randomUUID(),
  copy = randomUUID(),
  generation = randomUUID(),
  owner = randomUUID();
function pool(user: string, password: string, database = 'pilot_control_test') {
  return new Pool({
    host: '127.0.0.1',
    port: Number(process.env.DB_PORT),
    database,
    user,
    password,
  });
}
// eslint-disable-next-line max-lines-per-function -- Keep the isolated client lifecycle beside the ordered recovery rehearsal.
run('independent register and isolated restore', () => {
  const admin = pool('postgres', 'local_pilot_owner'),
    restore = pool('postgres', 'local_pilot_owner', 'pilot_restore_test'),
    source = pool('postgres', 'local_pilot_owner', 'pilot_latest_test'),
    reference = pool(
      'pilot_reference_reader',
      'local_inventory_only',
      'pilot_latest_test',
    ),
    ops = pool('pilot_sdsc_ops', 'local_review_only'),
    fernando = pool('pilot_fernando', 'local_approval_only'),
    disposal = pool('pilot_account_disposal', 'local_disposal_only'),
    notice = pool('pilot_notice_dispatch', 'local_sink_only');
  let latest: PoolClient,
    db: PoolClient,
    control: PoolClient,
    worker: PoolClient;
  beforeAll(async () => {
    if (
      process.env.DB_HOST !== '127.0.0.1' ||
      process.env.DB_DATABASE !== 'cilogon_pilot_test'
    )
      throw new Error('Local rehearsal only');
    latest = await reference.connect();
    db = await restore.connect();
    control = await admin.connect();
    worker = await disposal.connect();
    await control.query('TRUNCATE holds,reviews,backups,exclusions');
    await ops.query(
      'UPDATE gates SET available=false,dispatch=false,disposal=false,inventory_complete=false,unresolved=true',
    );
    for (const client of [db, source]) {
      await client.query('INSERT INTO users(id,username) VALUES($1,$2)', [
        owner,
        'fixture_' + owner,
      ]);
      await client.query(
        'INSERT INTO learner_profiles(user_id,cycle_generation,cycle_start) VALUES($1,$2,$3)',
        [owner, generation, time(0)],
      );
      await client.query(
        'UPDATE users SET created_at=$1, updated_at=$1 WHERE id=$2',
        [time(0), owner],
      );
    }
    await db.query(
      "INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [owner, 'a'.repeat(64)],
    );
  });
  afterAll(async () => {
    try {
      await source.query('DELETE FROM users WHERE id=$1', [owner]);
      await db.query('DELETE FROM users WHERE id=$1', [owner]);
    } finally {
      latest.release();
      db.release();
      control.release();
      worker.release();
      await Promise.all([
        source.end(),
        reference.end(),
        admin.end(),
        restore.end(),
        ops.end(),
        fernando.end(),
        disposal.end(),
        notice.end(),
      ]);
    }
  });
  it('limits discretionary holds to operations and Fernando', async () => {
    const external = register(worker, 'disposal');
    const change =
      'INSERT INTO holds(generation,active,reason) VALUES($1,$2,$3)';
    expect((await external.controls(generation)).originals).toBeNull();
    await expect(
      notice.query(change, [generation, true, 'review']),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      worker.query(change, [generation, false, 'resolved']),
    ).rejects.toMatchObject({ code: '42501' });
    await ops.query(change, [generation, true, 'review']);
    expect((await external.controls(generation)).hold).toBe(true);
    await fernando.query(change, [generation, false, 'resolved']);
    expect((await external.controls(generation)).hold).toBe(false);
  });
  it('prevents stale restores, stale sign-off, lost reservations and expired copies', async () => {
    const external = register(worker, 'disposal');
    await seedInventory();
    await checkReviews();
    await ops.query('UPDATE gates SET disposal=true,available=true');
    expect(
      (await external.controls(generation)).originals?.sort((a, b) => a - b),
    ).toEqual([+time(0), +time(0), +time(0), +time(9)]);
    expect(await external.reserve(generation, +time(68))).toBe(false);
    expect(await external.reserve(generation, +time(69))).toBe(true);
    await ops.query('UPDATE gates SET disposal=false,available=false');
    const inspect = (at: Date) => inspectRestore(db, control, copy, latest, at);
    await expect(inspect(time(12))).rejects.toThrow('inventory');
    expect(await purgeExclusions(control, time(69))).toBe(0);
    await external.confirm(generation);
    await expect(inspect(time(12))).rejects.toThrow('excluded');
    await ops.query('UPDATE gates SET unresolved=true');
    expect(await purgeExclusions(control, time(69))).toBe(0);
    await ops.query('UPDATE gates SET unresolved=false');
    expect(await purgeExclusions(control, new Date(+time(69) - 1000))).toBe(0);
    expect(await purgeExclusions(control, time(69))).toBe(1);
    await expect(inspect(time(69))).rejects.toThrow('Expired');
  });
  async function seedInventory() {
    await ops.query(
      'INSERT INTO backups(id,original,root_copy,affected) VALUES($1,$2,true,ARRAY[$3::uuid])',
      [backup, time(0), generation],
    );
    await ops.query(
      'INSERT INTO backups(id,original,root_copy,parents,affected) VALUES($1,$2,false,ARRAY[$3::uuid],ARRAY[]::uuid[])',
      [copy, time(10), backup],
    );
    await ops.query(
      'INSERT INTO backups(id,original,root_copy,affected) VALUES($1,$2,true,ARRAY[$3::uuid])',
      [randomUUID(), time(9), generation],
    );
  }
  async function checkReviews() {
    const inspect = (at: Date) => inspectRestore(db, control, copy, latest, at);
    await expect(inspect(time(11))).rejects.toThrow('inventory');
    await ops.query(
      'UPDATE gates SET inventory_complete=true,unresolved=false',
    );
    await expect(inspect(time(11))).rejects.toThrow('fenced');
    await quarantine(db, time(11));
    await expect(
      inspectRestore(db, control, copy, db, time(11)),
    ).rejects.toThrow('Unverified');
    const approved = (at: Date) =>
      reviewComplete(db, control, copy, latest, at);
    const unrelated = randomUUID();
    await ops.query(
      'INSERT INTO backups(id,original,root_copy,affected) VALUES($1,$2,true,ARRAY[]::uuid[])',
      [unrelated, time(9)],
    );
    await expect(
      inspectRestore(db, control, unrelated, latest, time(11)),
    ).rejects.toThrow('inventory mismatch');
    const evidence = await inspect(time(11));
    const sign = 'INSERT INTO reviews(revision,digest) VALUES($1,$2)';
    const values = [evidence.revision, evidence.digest];
    await expect(fernando.query(sign, values)).rejects.toThrow('incomplete');
    await ops.query(sign, values);
    expect(await approved(time(11))).toBe(false);
    await fernando.query(sign, values);
    expect(await approved(time(11))).toBe(true);
    await expect(approved(time(30))).rejects.toThrow('Expired');
    await db.query(
      "UPDATE learner_profiles SET display_name='Unreviewed' WHERE user_id=$1",
      [owner],
    );
    await expect(approved(time(11))).rejects.toThrow('Newer');
    await db.query(
      'UPDATE learner_profiles SET display_name=NULL WHERE user_id=$1',
      [owner],
    );
    await checkLineage(db, control, latest, ops, unrelated);
    expect(await approved(time(11))).toBe(false);
    await db.query(
      'UPDATE learner_profiles SET revision=revision+1 WHERE user_id=$1',
      [owner],
    );
    await expect(approved(time(11))).rejects.toThrow('Newer');
    await source.query(
      'UPDATE learner_profiles SET revision=revision+1 WHERE user_id=$1',
      [owner],
    );
    expect(await approved(time(11))).toBe(false);
    await source.query(
      "UPDATE learner_profiles SET display_name='Changed' WHERE user_id=$1",
      [owner],
    );
    await expect(approved(time(11))).rejects.toThrow('Newer');
    await ops.query('UPDATE gates SET disposal=true,available=true');
    await expect(approved(time(11))).rejects.toThrow('inventory');
  }
});
async function checkLineage(
  db: PoolClient,
  control: PoolClient,
  latest: PoolClient,
  ops: InstanceType<typeof Pool>,
  unrelated: string,
) {
  const add = (parents: string[]) =>
    ops.query<{ id: string; original: Date }>(
      'INSERT INTO backups(id,original,root_copy,parents,affected) VALUES($1,$2,false,$3,ARRAY[]::uuid[]) RETURNING id,original',
      [randomUUID(), time(12), parents],
    );
  await expect(add([copy, randomUUID()])).rejects.toThrow('Incomplete');
  await expect(add([backup, unrelated])).rejects.toThrow('Mixed');
  const combined = await add([backup, copy]);
  expect(combined.rows[0]?.original).toEqual(time(0));
  const invoke = () =>
    inspectRestore(db, control, combined.rows[0]!.id, latest, time(12));
  await expect(invoke()).resolves.toHaveProperty('digest');
  await control.query('BEGIN');
  try {
    await control.query('DELETE FROM backups WHERE id=$1', [copy]);
    await expect(invoke()).rejects.toThrow('Incomplete');
  } finally {
    await control.query('ROLLBACK');
  }
}
