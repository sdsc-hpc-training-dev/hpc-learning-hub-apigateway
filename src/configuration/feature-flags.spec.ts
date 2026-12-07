import { accountsEnabled, privateFeaturesEnabled } from './feature-flags';

it('requires the exact server accounts opt-in, independent of the legacy flag', () => {
  const previous = process.env.ENABLE_ACCOUNTS;
  try {
    delete process.env.ENABLE_ACCOUNTS;
    expect(accountsEnabled()).toBe(false);
    for (const value of ['', 'TRUE', ' true ', 'false', '1']) {
      expect(accountsEnabled(value)).toBe(false);
    }
    expect(accountsEnabled('true')).toBe(true);
  } finally {
    if (previous !== undefined) process.env.ENABLE_ACCOUNTS = previous;
  }
});

describe('private feature configuration', () => {
  it.each([undefined, '', 'false', 'FALSE', '0'])(
    'keeps private routes disabled for %p',
    (value) => {
      expect(privateFeaturesEnabled(value)).toBe(false);
    },
  );

  it.each(['true', 'TRUE', ' true '])(
    'enables private routes only for an explicit true value: %p',
    (value) => {
      expect(privateFeaturesEnabled(value)).toBe(true);
    },
  );
});
