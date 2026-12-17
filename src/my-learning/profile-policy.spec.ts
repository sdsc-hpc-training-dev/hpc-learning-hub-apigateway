import {
  preferredName,
  applyPreferences,
  retryAfter,
  vocabularyVersion,
} from './profile-policy';

it.each([
  'Jo',
  'a'.repeat(51),
  'A-B',
  'A 2',
  'a\nb',
  '__proto__',
  'A@C',
  '   ',
])('refuses invalid display name %p', (value) =>
  expect(() => preferredName(value)).toThrow(),
);
it('normalizes before counting code points', () => {
  expect(preferredName('  Jose\u0301   Ruiz  ')).toBe('José Ruiz');
  expect(preferredName('李文博')).toBe('李文博');
  expect(preferredName('a'.repeat(50))).toHaveLength(50);
});
it('preserves omitted groups; only an explicit empty selection clears one', () => {
  const old = { topics: ['python'], formats: ['tutorials'] };
  expect(applyPreferences(old, { topics: [] }, vocabularyVersion)).toEqual({
    ...old,
    topics: [],
  });
  for (const change of [
    { unknown: [] },
    { topics: ['python', 'python'] },
    { experience: ['new', 'regular'] },
    { resources: ['expanse', 'none'] },
    { topics: ['invalid'] },
  ]) {
    expect(() => applyPreferences(old, change, vocabularyVersion)).toThrow();
  }
  expect(() => applyPreferences(old, { topics: [] }, 'stale')).toThrow();
});
it('uses a rolling window and honors both exact resend boundaries', () => {
  const start = Date.UTC(2026, 0, 1);
  const sends = Array.from(
    { length: 5 },
    (_, i) => new Date(start + 60000 * i),
  );
  expect(retryAfter(sends.slice(0, 1), start + 59999)).toBe(1);
  expect(retryAfter(sends.slice(0, 1), start + 60000)).toBe(0);
  expect(retryAfter(sends, start + 3599999)).toBe(1);
  expect(retryAfter(sends, start + 3600000)).toBe(0);
});
