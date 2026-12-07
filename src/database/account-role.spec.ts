import type { Client } from 'pg';
import { changeRole, parseRoleChange } from './account-role';

const uuid = '9A170727-C4EE-4B59-82D6-46EF5219E000';
const valid = [uuid, 'LEARNER', 'MAINTAINER', 'PILOT-17'];
const input = parseRoleChange(valid);

it('requires an exact target, expected and distinct replacement role, and opaque ticket', () => {
  expect(input).toEqual({
    userId: uuid.toLowerCase(),
    expected: 'LEARNER',
    replacement: 'MAINTAINER',
    ticket: 'PILOT-17',
  });
  for (const invalid of [
    [],
    [...valid, 'extra'],
    ['', ...valid.slice(1)],
    ['not-a-uuid', ...valid.slice(1)],
    [uuid, 'learner', 'MAINTAINER', 'PILOT-17'],
    [uuid, 'LEARNER', 'owner', 'PILOT-17'],
    [uuid, 'ADMIN', 'ADMIN', 'PILOT-17'],
    [uuid, 'LEARNER', 'ADMIN', ''],
    [uuid, 'LEARNER', 'ADMIN', 'private note'],
    [uuid, 'LEARNER', 'ADMIN', 't'.repeat(81)],
  ])
    expect(() => parseRoleChange(invalid)).toThrow('Usage:');
});

function queryMock(roleRows: number, failAudit = false) {
  const query = jest.fn((statement: string) => {
    if (failAudit && statement.includes('account_role_audit')) {
      return Promise.reject(new Error('audit failure'));
    }
    return Promise.resolve({ rowCount: roleRows });
  });
  return { query, client: { query } as unknown as InstanceType<typeof Client> };
}

it('commits audit and revocation with the expected-role update', async () => {
  const { query, client } = queryMock(1);
  await changeRole(client, input);
  expect(
    query.mock.calls.map(([statement]) =>
      statement.trim().split(/\s+/).slice(0, 2).join(' '),
    ),
  ).toEqual([
    'BEGIN',
    'SET LOCAL',
    'SET LOCAL',
    'SELECT pg_advisory_xact_lock(hashtextextended($1,',
    'UPDATE public.users',
    'INSERT INTO',
    'UPDATE public.auth_sessions',
    'COMMIT',
  ]);
});

it.each([
  [0, false, 'expected role'],
  [1, true, 'audit failure'],
] as const)(
  'rolls back when the expected role or audit fails',
  async (roleRows, failAudit, error) => {
    const { query, client } = queryMock(roleRows, failAudit);
    await expect(changeRole(client, input)).rejects.toThrow(error);
    expect(query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(query).not.toHaveBeenCalledWith('COMMIT');
  },
);
