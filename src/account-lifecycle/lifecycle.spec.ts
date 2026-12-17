import {
  deadline,
  reminders,
  disposalAllowed,
  exclusionExpiry,
  historyExpiry,
  distinctContacts,
} from './lifecycle';

const day = 86400000;
it('clamps leap day, schedules separate UTC instants and excludes unconfirmed contacts', () => {
  const start = new Date('2024-02-29T12:00:00Z');
  expect(deadline(start).toISOString()).toBe('2025-02-28T12:00:00.000Z');
  expect(reminders(start).map((d) => d.toISOString().slice(0, 10))).toEqual([
    '2025-01-29',
    '2025-02-21',
    '2025-02-26',
    '2025-02-27',
  ]);
  expect(
    distinctContacts('a@example.test', 'a@example.test', true),
  ).toHaveLength(1);
  expect(distinctContacts(null, 'b@example.test', false)).toEqual([]);
});
it('requires each actual attempt and an available sign-in even when delivery failed', () => {
  const facts = {
    enabled: true,
    available: true,
    hold: false,
    generation: 'a',
    expected: 'a',
    due: 1,
    now: 1,
    attempts: [1, 1, 1, 1],
    destinations: 1,
  };
  expect(disposalAllowed(facts)).toBe(true);
  for (const difference of [
    { enabled: false },
    { available: false },
    { generation: 'b' },
    { now: 0 },
    { hold: true },
    { attempts: [1, 0, 1, 1] },
    { destinations: 0 },
    { attempts: [] },
  ]) {
    expect(disposalAllowed({ ...facts, ...difference })).toBe(false);
  }
});
it('does not extend retention for copies or clean backups and blocks unknown inventories', () => {
  expect(historyExpiry(day * 12)).toBe(day * 42);
  expect(exclusionExpiry(day * 12, [0, 9 * day, 0])).toBe(day * 69);
  expect(exclusionExpiry(day * 12, null)).toBeNull();
  expect(exclusionExpiry(day * 12, [])).toBe(day * 42);
});
