import { identities, mailbox, clock } from './learner-account';
export function lifecycleFixture() {
  return {
    owners: identities.slice(0, 2).map((a) => ({ ...a })),
    mailbox: new Map(mailbox),
    clock: { ...clock },
    paused: false,
    crashAfterTransport: false,
    workers: ['first', 'second'],
  };
}
