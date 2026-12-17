type Outcome = 'accepted' | 'rejected' | 'dispatched' | 'unknown';
export interface Transport {
  lookup: (key: string) => Promise<Outcome | 'absent'>;
  send: (key: string, recipient: string, body: string) => Promise<Outcome>;
}
export function notice(due: Date) {
  return `Your HPC Learning Hub account is scheduled for deletion on ${due.toUTCString()}. Your profile, contact details, preferences, bookmarks and personal learning paths will be removed. To keep them, open the Learning Hub through the private pilot, choose Sign in and use your UC San Diego identity through CILogon before that date.`;
}
export async function reconcile(
  transport: Transport,
  key: string,
  address: string,
  due: Date,
  authorize: () => Promise<boolean> = () => Promise.resolve(true),
) {
  const proof = await transport.lookup(key);
  if (proof !== 'absent') return proof;
  if (!(await authorize())) return 'unknown';
  return transport.send(key, address, notice(due));
}
