import { confirmationSink } from './confirmation-sink';

const fixture = {
  PILOT_CONFIRMATION_SINK: 'memory',
  PILOT_TEST_DB: '1',
  DB_HOST: '127.0.0.1',
  DB_DATABASE: 'cilogon_pilot_test',
  DB_USERNAME: 'cilogon_pilot_runtime',
  CILOGON_REDIRECT_URI:
    'https://learning-hub.example.test/api/v1/auth/cilogon/callback',
};
describe('isolated confirmation transport', () => {
  it('is disabled by default', () => {
    expect(confirmationSink({})).toBeNull();
  });
  it.each(Object.keys(fixture))('refuses unexpected %s', (key) => {
    expect(() =>
      confirmationSink({ ...fixture, [key]: 'unexpected' }),
    ).toThrow();
  });
  it('accepts only synthetic contacts and forgets links after handoff, expiry or shutdown', async () => {
    jest.useFakeTimers();
    try {
      const inbox = confirmationSink(fixture)!;
      const to = 'one@example.test';
      const fragment = '#confirm=synthetic&version=1';
      await expect(inbox.send('one@example.org', fragment)).rejects.toThrow();
      await inbox.send(to, fragment);
      expect(inbox.take(to)).toBe(
        'https://learning-hub.example.test/account' + fragment,
      );
      expect(inbox.take(to)).toBeUndefined();
      await inbox.send(to, fragment);
      jest.advanceTimersByTime(3600000);
      expect(inbox.take(to)).toBeUndefined();
      await inbox.send(to, fragment);
      inbox.onModuleDestroy();
      expect(inbox.take(to)).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
