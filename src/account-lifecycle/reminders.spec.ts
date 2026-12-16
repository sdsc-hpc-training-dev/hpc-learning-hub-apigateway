import { notice, reconcile, type Transport } from './reminders';
import { canRestore } from './recovery';
const due = new Date('2027-12-01T12:01:02Z');
it('sends separately, never includes a recipient in the body, and never retries ambiguous attempts', async () => {
  const transport: Transport = {
    lookup: jest
      .fn()
      .mockResolvedValueOnce('absent')
      .mockResolvedValueOnce('unknown')
      .mockResolvedValue('rejected'),
    send: jest.fn().mockResolvedValue('rejected'),
  };
  const text = notice(due);
  expect(text).toContain('12:01:02 GMT');
  expect(text).not.toMatch(/@|http|<img/i);
  expect(await reconcile(transport, 'opaque', 'a@example.test', due)).toBe(
    'rejected',
  );
  expect(await reconcile(transport, 'opaque', 'a@example.test', due)).toBe(
    'unknown',
  );
  expect(await reconcile(transport, 'opaque', 'a@example.test', due)).toBe(
    'rejected',
  );
  expect(transport.send).toHaveBeenCalledTimes(1);
  expect(transport.send).toHaveBeenCalledWith('opaque', 'a@example.test', text);
});
it('rejects untracked backups, expired copies and reintroduced generations', () => {
  const now = 31 * 86400000;
  expect(canRestore(now, null, [], new Set())).toBe(false);
  expect(canRestore(now, [0, now - 1], [], new Set())).toBe(false);
  expect(canRestore(now, [now - 1], ['old'], new Set(['old']))).toBe(false);
  expect(canRestore(now, [now - 1], ['current'], new Set(['old']))).toBe(true);
});
