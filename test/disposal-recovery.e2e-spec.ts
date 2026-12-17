import { runTick } from '../src/account-lifecycle/scheduler';
import type { Ports } from '../src/account-lifecycle/worker';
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
  it('uses separate restricted principals and reconciles uncertain transport before retry', async () => {
    await tickRehearsal(db);
  });
  it('rechecks replacements per milestone and purges only closed history at day 30', () =>
    replacementRehearsal(db));
  it.each([
    'accepted',
    'partial',
    'rejected',
    'dispatched',
    'unknown',
    'renewed',
    'missed',
    'rollback',
    'same',
    'secondary',
    'neither',
    'unavailable',
    'hold',
    'paused',
  ])('protects independent data after %s', (scenario) =>
    rehearse(db, scenario),
  );
});
function fixtures(scenario: string) {
  const send = jest.fn((_key: string, address: string) => {
    if (scenario === 'unknown' && address === 'b@example.test')
      return Promise.resolve('unknown' as const);
    if (scenario === 'dispatched')
      return Promise.resolve('dispatched' as const);
    if (
      scenario === 'accepted' ||
      (scenario === 'partial' && address === 'a@example.test')
    )
      return Promise.resolve('accepted' as const);
    return Promise.resolve('rejected' as const);
  });
  let enabled = true;
  let atDeadline = false;
  const ports = {
    controls: () =>
      Promise.resolve({
        dispatch: enabled,
        disposal: enabled && !(atDeadline && scenario === 'paused'),
        hold: atDeadline && scenario === 'hold',
        available: !(atDeadline && scenario === 'unavailable'),
        originals: [],
      }),
    reserve: () => Promise.resolve(true),
    confirm: () => Promise.resolve(),
    key: randomBytes(32),
    transport: { send, lookup: () => Promise.resolve('absent' as const) },
  };

  return {
    ports,
    send,
    reachDeadline: () => {
      atDeadline = true;
    },
    stop: () => {
      enabled = false;
    },
  };
}
async function assertSchedule(
  start: Date,
  scenario: string,
  send: ReturnType<typeof fixtures>['send'],
  run: (date: Date) => ReturnType<typeof evaluateCycle>,
) {
  const times = reminders(start);
  expect(times.map((d) => d.toISOString())).toEqual(
    ['2025-01-29', '2025-02-21', '2025-02-26', '2025-02-27'].map(
      (day) => day + 'T12:00:00.000Z',
    ),
  );
  for (const date of times) {
    if (scenario === 'missed' && date === times[0]) continue;
    const before = send.mock.calls.length;
    expect((await run(date)).disposed).toBe(0);
    if (scenario !== 'unknown') {
      const addresses =
        scenario === 'neither'
          ? []
          : scenario === 'secondary'
            ? ['b@example.test']
            : scenario === 'same'
              ? ['a@example.test']
              : ['a@example.test', 'b@example.test'];
      expect(
        send.mock.calls.slice(before).map(([, address]) => address),
      ).toEqual(addresses);
      expect((await run(date)).attempted).toBe(0);
      expect(send).toHaveBeenCalledTimes(before + addresses.length);
    }
  }
  expect((await run(new Date(deadline(start).getTime() - 1))).disposed).toBe(0);
}
async function rehearse(db: InstanceType<typeof Pool>, scenario: string) {
  const owner = randomUUID(),
    generation = randomUUID(),
    start = new Date('2024-02-29T12:00:00Z');
  const client = await db.connect();
  const { send, ports, stop, reachDeadline } = fixtures(scenario);
  const counts = async () =>
    (
      await client.query(
        'SELECT (SELECT count(*) FROM training_materials) materials,(SELECT count(*) FROM bug_reports) bugs, (SELECT count(*) FROM site_feedback) feedback, (SELECT count(*) FROM curated_learning_paths) paths,(SELECT count(*) FROM users WHERE id<>$1) others',
        [owner],
      )
    ).rows;
  const run = (date: Date) =>
    evaluateCycle(client, generation, ports, () => date);
  try {
    const baseline = await counts();
    await seed(client, owner, generation, start);
    if (scenario === 'same')
      await client.query(
        'UPDATE learner_profiles SET additional_email=email WHERE user_id=$1',
        [owner],
      );
    if (scenario === 'secondary' || scenario === 'neither')
      await client.query(
        'UPDATE learner_profiles SET email=NULL,verified_at=CASE WHEN $2 THEN NULL ELSE verified_at END WHERE user_id=$1',
        [owner, scenario === 'neither'],
      );
    await assertSchedule(start, scenario, send, run);
    reachDeadline();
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
    const gone = [
      'accepted',
      'rejected',
      'dispatched',
      'partial',
      'secondary',
      'same',
    ].includes(scenario);
    const required = ['same', 'secondary'].includes(scenario) ? 4 : 8;
    expect(result.disposed).toBe(Number(gone));
    if (gone) {
      expect(send).toHaveBeenCalledTimes(required);
      expect((await run(deadline(start))).disposed).toBe(0);
    }
    expect(
      (await client.query('SELECT id FROM users WHERE id=$1', [owner]))
        .rowCount,
    ).toBe(gone ? 0 : 1);
    expect(await counts()).toEqual(baseline);
    if (scenario === 'renewed' || gone)
      await checkHistory(client, generation, required, gone);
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
async function checkHistory(
  client: PoolClient,
  generation: string,
  required: number,
  gone: boolean,
) {
  expect(
    (
      await client.query(
        'SELECT 1 FROM notice_attempts WHERE generation=$1 AND closed_at IS NOT NULL',
        [generation],
      )
    ).rowCount,
  ).toBe(required);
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

function principal(user: string, password: string) {
  return new Pool({
    host: '127.0.0.1',
    port: Number(process.env.DB_PORT),
    database: 'cilogon_pilot_test',
    user,
    password,
  });
}
function lostReply(client: PoolClient) {
  const proofs = new Set<string>();
  let simulateCrash = true;
  const send = jest.fn(async (key: string) => {
    proofs.add(key);
    const { rows } = await client.query<{ idle: boolean }>(
      `SELECT state='idle' AND xact_start IS NULL AS idle FROM pg_stat_activity
       WHERE usename='pilot_notice_dispatch' AND datname=current_database()`,
    );
    if (!rows[0]?.idle) throw new Error('Open transaction');
    if (simulateCrash) {
      simulateCrash = false;
      throw new Error('Lost reply');
    }
    return 'rejected' as const;
  });
  return { proofs, send };
}
async function tickRehearsal(db: InstanceType<typeof Pool>) {
  const owner = randomUUID(),
    generation = randomUUID(),
    start = new Date('2024-02-29T12:00:00Z');
  const dispatch = principal('pilot_notice_dispatch', 'local_sink_only');
  const disposal = principal('pilot_account_disposal', 'local_disposal_only');
  const client = await db.connect(),
    sender = await dispatch.connect(),
    remover = await disposal.connect();
  const fixture = fixtures('rejected');
  const { proofs, send } = lostReply(client);
  const ports: Ports = {
    ...fixture.ports,
    transport: {
      lookup: (key) => Promise.resolve(proofs.has(key) ? 'accepted' : 'absent'),
      send,
    },
  };
  const [first, ...later] = reminders(start);
  const tick = (date: Date) =>
    runTick(sender, 'dispatch', ports, true, () => date);
  try {
    await seed(client, owner, generation, start);
    await expect(
      sender.query('DELETE FROM public.users WHERE false'),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      remover.query('SELECT email FROM public.learner_profiles LIMIT 0'),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(runTick(sender, 'disposal', ports, true)).rejects.toThrow(
      'principal',
    );
    expect((await runTick(sender, 'dispatch', ports)).attempted).toBe(0);
    expect((await tick(first!)).held).toBeGreaterThan(0);
    expect((await tick(first!)).attempted).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
    for (const date of later) await tick(date);
    expect(send).toHaveBeenCalledTimes(8);
    const due = () => deadline(start);
    const stopped = {
      ...ports,
      controls: async () => ({
        ...(await ports.controls(generation)),
        disposal: false,
      }),
    };
    expect(
      (await runTick(remover, 'disposal', stopped, true, due)).disposed,
    ).toBe(0);
    const totals = await runTick(remover, 'disposal', ports, true, due);
    expect(totals).toMatchObject({ disposed: 1, failed: 0 });
    expect(JSON.stringify(totals)).not.toContain(generation);
  } finally {
    await client.query('DELETE FROM notice_attempts WHERE generation=$1', [
      generation,
    ]);
    await client.query('DELETE FROM disposal_exclusions WHERE generation=$1', [
      generation,
    ]);
    await client.query('DELETE FROM auth_identities WHERE user_id=$1', [owner]);
    await client.query('DELETE FROM users WHERE id=$1', [owner]);
    sender.release();
    remover.release();
    client.release();
    await dispatch.end();
    await disposal.end();
  }
}
async function replacementRehearsal(db: InstanceType<typeof Pool>) {
  const client = await db.connect();
  const owner = randomUUID(),
    generation = randomUUID(),
    start = new Date('2024-02-29T12:00:00Z');
  const { send, ports } = fixtures('rejected');
  const dates = reminders(start);
  const run = (index: number) =>
    evaluateCycle(client, generation, ports, () => dates.at(index)!);
  const count = async () =>
    (
      await client.query('SELECT 1 FROM notice_attempts WHERE generation=$1', [
        generation,
      ])
    ).rowCount;
  try {
    await seed(client, owner, generation, start);
    await run(0);
    await client.query(
      "UPDATE learner_profiles SET additional_email='c@example.test',verified_at=NULL,address_version=address_version+1 WHERE user_id=$1",
      [owner],
    );
    await run(1);
    await client.query(
      'UPDATE learner_profiles SET verified_at=now() WHERE user_id=$1',
      [owner],
    );
    await run(2);
    expect(send.mock.calls.map(([, address]) => address)).toEqual([
      'a@example.test',
      'b@example.test',
      'a@example.test',
      'a@example.test',
      'c@example.test',
    ]);
    await maintainHistory(client);
    expect(await count()).toBe(5);
    await client.query(
      'UPDATE learner_profiles SET cycle_generation=gen_random_uuid(),cycle_start=now() WHERE user_id=$1',
      [owner],
    );
    await run(3);
    expect(send).toHaveBeenCalledTimes(5);
    await client.query(
      "UPDATE notice_attempts SET closed_at=clock_timestamp()-interval '720 hours'+interval '1 minute' WHERE generation=$1 AND closed_at IS NOT NULL",
      [generation],
    );
    await maintainHistory(client);
    expect(await count()).toBe(5);
    await client.query(
      "UPDATE notice_attempts SET closed_at=clock_timestamp()-interval '720 hours' WHERE generation=$1 AND closed_at IS NOT NULL",
      [generation],
    );
    await maintainHistory(client);
    expect(await count()).toBe(0);
  } finally {
    await client.query('DELETE FROM notice_attempts WHERE generation=$1', [
      generation,
    ]);
    await client.query('DELETE FROM auth_identities WHERE user_id=$1', [owner]);
    await client.query('DELETE FROM users WHERE id=$1', [owner]);
    client.release();
  }
}
