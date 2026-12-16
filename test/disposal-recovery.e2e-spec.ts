import { randomUUID, randomBytes } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import {
  evaluateCycle,
  maintainHistory,
} from '../src/account-lifecycle/worker';
import { reminders, deadline } from '../src/account-lifecycle/lifecycle';

const suite = process.env.PILOT_TEST_DB === '1' ? describe : describe.skip;
suite('local disposal and renewal rehearsal', () => {
  const db = new Pool({
    host: '127.0.0.1',
    port: Number(process.env.DB_PORT),
    database: 'cilogon_pilot_test',
    user: 'postgres',
    password: 'local_pilot_owner',
  });
  beforeAll(() => {
    if (
      process.env.DB_HOST !== '127.0.0.1' ||
      process.env.DB_DATABASE !== 'cilogon_pilot_test'
    )
      throw new Error('Requires disposable pilot');
  });
  afterAll(async () => {
    await db.end();
  });
  it.each(['rejected', 'unknown', 'renewed', 'missed', 'rollback'])(
    'protects independent data after %s',
    (scenario) => rehearse(db, scenario),
  );
});
function fixtures(scenario: string) {
  const send = jest.fn((_key: string, address: string) =>
    Promise.resolve(
      scenario === 'unknown' && address === 'b@example.test'
        ? ('unknown' as const)
        : ('rejected' as const),
    ),
  );
  let enabled = true;
  const ports = {
    controls: () =>
      Promise.resolve({
        dispatch: enabled,
        disposal: enabled,
        hold: false,
        available: true,
        originals: [],
      }),
    reserve: () => Promise.resolve(true),
    key: randomBytes(32),
    transport: { send, lookup: () => Promise.resolve('absent' as const) },
  };

  return {
    ports,
    send,
    stop: () => {
      enabled = false;
    },
  };
}
async function rehearse(db: InstanceType<typeof Pool>, scenario: string) {
  const owner = randomUUID(),
    generation = randomUUID(),
    start = new Date('2024-02-29T12:00:00Z');
  const client = await db.connect();
  const { send, ports, stop } = fixtures(scenario);
  const counts = async () =>
    (
      await client.query(
        'SELECT (SELECT count(*) FROM training_materials) materials,(SELECT count(*) FROM bug_reports) bugs,(SELECT count(*) FROM users WHERE id<>$1) others',
        [owner],
      )
    ).rows;
  const run = (date: Date) =>
    evaluateCycle(client, generation, ports, () => date);
  try {
    const baseline = await counts();
    await seed(client, owner, generation, start);
    const times = reminders(start);
    for (const date of times) {
      if (scenario === 'missed' && date === times[0]) continue;
      await run(date);
      await run(date);
    }
    if (scenario === 'renewed')
      await client.query(
        'UPDATE learner_profiles SET cycle_generation=gen_random_uuid(),cycle_start=now() WHERE user_id=$1',
        [owner],
      );
    if (scenario === 'rollback') {
      await client.query(
        'INSERT INTO disposal_exclusions(generation,disposed_at) VALUES($1,now())',
        [generation],
      );
      await expect(run(deadline(start))).rejects.toThrow('reconciliation');
      stop();
    }
    const result = await run(deadline(start));
    const gone = scenario === 'rejected';
    expect(result.disposed).toBe(Number(gone));
    if (gone) expect(send).toHaveBeenCalledTimes(8);
    expect(
      (await client.query('SELECT id FROM users WHERE id=$1', [owner]))
        .rowCount,
    ).toBe(gone ? 0 : 1);
    expect(await counts()).toEqual(baseline);
    if (scenario === 'renewed' || gone) {
      expect(
        (
          await client.query(
            'SELECT 1 FROM notice_attempts WHERE generation=$1 AND closed_at IS NOT NULL',
            [generation],
          )
        ).rowCount,
      ).toBe(8);
      if (gone) {
        await maintainHistory(client);
        expect(
          (
            await client.query(
              'SELECT 1 FROM notice_attempts WHERE generation=$1',
              [generation],
            )
          ).rowCount,
        ).toBe(0);
      }
    }
  } finally {
    for (const table of ['notice_attempts', 'disposal_exclusions'])
      await client.query(`DELETE FROM ${table} WHERE generation=$1`, [
        generation,
      ]);
    await client.query('DELETE FROM auth_identities WHERE user_id=$1', [owner]);
    await client.query('DELETE FROM users WHERE id=$1', [owner]);
    client.release();
  }
}
async function seed(
  client: PoolClient,
  owner: string,
  generation: string,
  start: Date,
) {
  await client.query('INSERT INTO users(id,username) VALUES($1,$2)', [
    owner,
    'test_' + owner,
  ]);
  await client.query(
    "INSERT INTO auth_identities(user_id,issuer,subject) VALUES($1,'https://example.test',$2)",
    [owner, generation],
  );
  await client.query(
    `INSERT INTO learner_profiles(user_id,cycle_start,cycle_generation,email,additional_email,verified_at)
 VALUES($1,$2,$3,'a@example.test','b@example.test',now())`,
    [owner, start, generation],
  );
}
