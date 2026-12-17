import type { PoolClient } from 'pg';
import { ancestry, inventory } from './recovery-inventory';

const root = {
  id: 'original',
  original: new Date(0),
  affected: ['a'],
  parents: [] as string[],
  root_copy: true,
};
const child = { ...root, id: 'child', parents: [root.id], root_copy: false };
function fixture(rows: unknown[]) {
  const query = jest.fn().mockResolvedValue({ rows });
  return { query, client: { query } as unknown as PoolClient };
}

describe('recovery evidence cannot be presumed', () => {
  it.each([
    { rows: [], problem: 'unavailable' },
    { rows: [{ ...root, blocked: true }], problem: 'unavailable' },
    { rows: [child], problem: 'missing' },
    { rows: [root, { ...root, id: 'other' }], problem: 'Mixed' },
    { rows: [root, { ...child, parents: ['child'] }], problem: 'cyclic' },
    { rows: [root, { ...child, parents: ['other'] }], problem: 'Incomplete' },
    {
      rows: [root, { ...child, original: new Date(1) }],
      problem: 'Inconsistent',
    },
    { rows: [root, { ...child, affected: [] }], problem: 'Inconsistent' },
  ])('rejects $problem ancestry', async ({ rows, problem }) => {
    await expect(ancestry(fixture(rows).client, child.id)).rejects.toThrow(
      problem,
    );
  });

  it('accepts a child ordered before its verified parent', async () => {
    expect(
      (await ancestry(fixture([child, root]).client, child.id)).lineage,
    ).toEqual([
      ['child', ['original']],
      ['original', []],
    ]);
  });

  it.each([
    { row: undefined, problem: 'Unverified' },
    { row: { valid: false }, problem: 'Unverified' },
    { row: { valid: true, generations: [''] }, problem: 'Unverified' },
    {
      row: { valid: true, generations: [], fenced: false },
      problem: 'not fenced',
    },
  ])(
    'closes the read transaction on $problem evidence',
    async ({ row, problem }) => {
      const { query, client } = fixture([row]);
      await expect(inventory(client, new Date(0))).rejects.toThrow(problem);
      expect(query).toHaveBeenLastCalledWith('ROLLBACK');
    },
  );

  it('never reads login secrets in the reference transaction', async () => {
    const row = { valid: true, generations: [], digest: 'a' };
    const { query, client } = fixture([row]);
    await expect(inventory(client, new Date(0), true)).resolves.toEqual(row);
    expect(query).toHaveBeenNthCalledWith(
      3,
      expect.not.stringMatching(
        /auth_sessions|auth_challenges|oidc_login_transactions/,
      ),
      [new Date(0), true],
    );
  });
});
