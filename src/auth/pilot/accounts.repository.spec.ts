import type { DataSource, EntityManager } from 'typeorm';
import { AccountsRepository } from './accounts.repository';

it('commits the browser-bound attempt before running expired-row cleanup', async () => {
  const order: string[] = [];
  const transaction = async (
    _isolation: string,
    run: (db: EntityManager) => Promise<void>,
  ) => {
    await run({
      query: (sql: string) => {
        if (sql.includes('SELECT epoch'))
          return Promise.resolve([{ epoch: '1' }]);
        order.push(sql.includes('pg_advisory_xact_lock') ? 'lock' : 'insert');
        return Promise.resolve([]);
      },
    } as unknown as EntityManager);
    order.push('commit');
  };
  const query = () => {
    order.push('cleanup');
    return Promise.resolve([]);
  };
  const accounts = new AccountsRepository({
    query,
    transaction,
  } as unknown as DataSource);

  await accounts.startAttempt('state-hash', 'binding-hash', {
    nonce: 'nonce',
    pkceVerifier: 'verifier',
  });
  expect(order).toEqual(['lock', 'lock', 'insert', 'commit', 'cleanup']);
});
