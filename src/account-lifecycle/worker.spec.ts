import type { PoolClient } from 'pg';
import { deadline, reminders } from './lifecycle';
import { evaluateCycle, type Ports } from './worker';
import { runTick } from './scheduler';

const start = new Date('2024-02-29T15:30:00Z');
const dates = reminders(start);
const due = deadline(start);
const current = {
  cycle_start: start,
  cycle_generation: 'test',
  user_id: 'owner',
  email: 'test@example.test',
  additional_email: null,
  verified_at: null,
  address_version: 1,
};
const complete = [30, 7, 2, 1].map((milestone, i) => ({
  milestone,
  attempted_at: dates.at(i),
  recipient_count: 1,
  outcome: 'dispatched',
}));

function scenario() {
  const gates = {
    dispatch: true,
    disposal: true,
    hold: false,
    available: true,
    originals: [] as number[],
  };
  const send = jest
    .fn<
      ReturnType<Ports['transport']['send']>,
      Parameters<Ports['transport']['send']>
    >()
    .mockResolvedValue('rejected');
  const confirm = jest.fn().mockResolvedValue(undefined);
  const reserve = jest.fn().mockResolvedValue(true);
  const ports: Ports = {
    controls: () => Promise.resolve(gates),
    reserve,
    confirm,
    key: Buffer.alloc(32, 1),
    transport: { lookup: () => Promise.resolve('absent'), send },
  };
  const state = {
    allowed: true,
    cycles: [current],
    owner: true,
    rows: [current],
    attempts: complete,
    claimed: true,
    already: false,
    success: true,
  };
  let destination: string | undefined;
  const query = jest.fn((sql: string, params: unknown[]) => {
    const rows = () => {
      if (sql.includes('current_user=')) return [{ allowed: state.allowed }];
      if (sql.includes('ORDER BY cycle_start')) return state.cycles;
      if (sql.includes('SELECT user_id')) return state.owner ? [current] : [];
      if (sql.includes('JOIN users')) return state.rows;
      if (sql.includes('INSERT INTO notice_attempts'))
        destination = (params[2] as string[])[0];
      if (sql.includes('SELECT destination_key'))
        return state.claimed
          ? [
              {
                destination_key: destination,
                recipient_count: 1,
                attempted_at: state.already ? dates[0] : null,
              },
            ]
          : [];
      if (sql.includes('SELECT milestone')) return state.attempts;
      if (sql.includes('SELECT public.dispose_due'))
        return [{ disposed: state.success }];
      return [];
    };
    return Promise.resolve({ rows: rows(), rowCount: state.success ? 1 : 0 });
  });
  const db = { query } as unknown as PoolClient;
  const run = (at: Date) => evaluateCycle(db, 'test', ports, () => at);
  return { db, query, run, state, gates, ports, send, reserve, confirm };
}

it('leaves timers off and refuses a mismatched worker credential or missing secret', async () => {
  const { db, query, ports, state } = scenario();
  expect((await runTick(db, 'dispatch', ports)).due).toBe(0);
  expect(query).not.toHaveBeenCalled();
  state.allowed = false;
  await expect(runTick(db, 'disposal', ports, true)).rejects.toThrow(
    'principal',
  );
  await expect(
    evaluateCycle(db, 'test', { ...ports, key: Buffer.alloc(0) }),
  ).rejects.toThrow('configuration');
  await expect(evaluateCycle(db, '', ports)).rejects.toThrow('configuration');
});

it('serializes independently authorized reminder and disposal ticks and reports anonymous totals only', async () => {
  const { db, ports, send, confirm, state } = scenario();
  const first = () => dates[0]!;
  expect((await runTick(db, 'dispatch', ports, true, () => start)).due).toBe(0);
  expect((await runTick(db, 'disposal', ports, true, first)).disposed).toBe(0);
  expect(await runTick(db, 'dispatch', ports, true, first)).toEqual({
    due: 1,
    attempted: 1,
    rejected: 1,
    disposed: 0,
    held: 0,
    missed: 0,
    failed: 0,
  });
  expect(send).toHaveBeenCalledTimes(1);
  state.attempts = [];
  expect((await runTick(db, 'disposal', ports, true, () => due)).missed).toBe(
    1,
  );
  state.attempts = complete;
  expect((await runTick(db, 'disposal', ports, true, () => due)).disposed).toBe(
    1,
  );
  expect(confirm).toHaveBeenCalledWith('test');
  state.success = false;
  expect((await runTick(db, 'disposal', ports, true, () => due)).failed).toBe(
    1,
  );
});

it('blocks dispatch on renewal, disabled access, unavailable evidence and replacement', async () => {
  const { run, state, gates, send } = scenario();
  const first = dates[0]!;
  state.owner = false;
  expect((await run(first)).held).toBe(1);
  state.owner = true;
  state.rows = [];
  expect((await run(first)).held).toBe(1);
  state.rows = [current];
  gates.hold = true;
  expect((await run(first)).held).toBe(1);
  gates.hold = false;
  gates.available = false;
  expect((await run(first)).held).toBe(1);
  gates.available = true;
  gates.dispatch = false;
  expect((await run(first)).attempted).toBe(0);
  gates.dispatch = true;
  state.claimed = false;
  expect((await run(first)).held).toBe(1);
  state.claimed = true;
  state.already = true;
  expect((await run(first)).attempted).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it('rechecks a pause after lookup and never treats a lost response as proof', async () => {
  const { run, gates, ports, send } = scenario();
  ports.transport.lookup = () => {
    gates.dispatch = false;
    return Promise.resolve('absent');
  };
  expect((await run(dates[0]!)).held).toBe(1);
  expect(send).not.toHaveBeenCalled();
  gates.dispatch = true;
  ports.transport.lookup = () => Promise.reject(new Error('offline'));
  expect((await run(dates[0]!)).held).toBe(1);
  ports.transport.lookup = () => Promise.resolve('accepted');
  expect((await run(dates[0]!)).attempted).toBe(1);
  expect(send).not.toHaveBeenCalled();
});

it.each([
  { recipient_count: 2 },
  { outcome: 'unknown' },
  { outcome: '' },
  { attempted_at: undefined },
  { attempted_at: start },
  { attempted_at: due },
])('never disposes without complete proof: %j', async (change) => {
  const { run, state, reserve } = scenario();
  state.attempts = [{ ...complete[0]!, ...change }, ...complete.slice(1)];
  expect((await run(due)).missed).toBe(1);
  expect(reserve).not.toHaveBeenCalled();
});

it('requires a matching independent exclusion and rechecks the hold after reservation', async () => {
  const { run, gates, reserve } = scenario();
  gates.disposal = false;
  expect((await run(due)).disposed).toBe(0);
  gates.disposal = true;
  reserve.mockResolvedValueOnce(false);
  expect((await run(due)).held).toBe(1);
  reserve.mockImplementationOnce(() => {
    gates.hold = true;
    return Promise.resolve(true);
  });
  expect((await run(due)).held).toBe(1);
  gates.hold = false;
  reserve.mockImplementationOnce(() => {
    gates.originals = [due.getTime()];
    return Promise.resolve(true);
  });
  expect((await run(due)).held).toBe(1);
});
