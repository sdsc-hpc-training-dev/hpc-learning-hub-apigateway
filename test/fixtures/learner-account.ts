export { clock } from './pilot-login';
export const identities = [
  'eligible',
  'other-idp',
  'same-name',
  'incomplete',
  'no-email',
  'legacy',
].map((sub) => ({
  sub,
  displayName:
    sub === 'incomplete' ? null : sub === 'legacy' ? 'Legacy-Name' : 'Alex Lee',
  email: sub === 'no-email' ? null : 'shared@example.test',
}));
export const mailbox = new Map<string, string>();
