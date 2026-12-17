import type { OnModuleDestroy } from '@nestjs/common';

const fixtureOrigin = 'https://learning-hub.example.test';

// Only the in-process fixture can take a link. No HTTP route or persistent mailbox.
class LocalInbox implements OnModuleDestroy {
  private readonly mail = new Map<
    string,
    { link: string; timer: NodeJS.Timeout }
  >();

  send(address: string, fragment: string): Promise<void> {
    if (
      !/^[^@\s]+@example\.test$/i.test(address) ||
      !fragment.startsWith('#confirm=')
    )
      return Promise.reject(new Error('Expected a synthetic confirmation'));
    this.take(address);
    if (this.mail.size >= 100)
      return Promise.reject(new Error('Test inbox full'));
    const timer = setTimeout(() => this.mail.delete(address), 3600000);
    timer.unref();
    this.mail.set(address, {
      link: fixtureOrigin + '/account' + fragment,
      timer,
    });
    return Promise.resolve();
  }
  take(address: string) {
    const entry = this.mail.get(address);
    if (!entry) return undefined;
    clearTimeout(entry.timer);
    this.mail.delete(address);
    return entry.link;
  }
  onModuleDestroy() {
    for (const key of this.mail.keys()) this.take(key);
  }
}
export type ConfirmationInbox = LocalInbox;

export function confirmationSink(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ConfirmationInbox | null {
  if (!env.PILOT_CONFIRMATION_SINK) return null;
  if (
    env.PILOT_CONFIRMATION_SINK !== 'memory' ||
    env.PILOT_TEST_DB !== '1' ||
    env.DB_HOST !== '127.0.0.1' ||
    env.DB_DATABASE !== 'cilogon_pilot_test' ||
    env.DB_USERNAME !== 'cilogon_pilot_runtime' ||
    env.CILOGON_REDIRECT_URI !== fixtureOrigin + '/api/v1/auth/cilogon/callback'
  )
    throw new Error('Confirmation sink requires the isolated local fixture');
  return new LocalInbox();
}
