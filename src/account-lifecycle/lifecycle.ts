const day = 86400000;
export function deadline(start: Date): Date {
  const due = new Date(start);
  due.setUTCFullYear(start.getUTCFullYear() + 1);
  if (due.getUTCMonth() !== start.getUTCMonth()) due.setUTCDate(0);
  return due;
}
export function reminders(start: Date) {
  return [30, 7, 2, 1].map(
    (offset) => new Date(deadline(start).getTime() - offset * day),
  );
}
export function distinctContacts(
  campus: string | null,
  other: string | null,
  verified: boolean,
) {
  const values = [campus, verified ? other : null].filter(
    (v): v is string => !!v,
  );
  return [...new Map(values.map((v) => [v.toLowerCase(), v])).values()];
}
interface DisposalFacts {
  enabled: boolean;
  available: boolean;
  hold: boolean;
  generation: string;
  expected: string;
  due: number;
  now: number;
  attempts: number[];
  destinations: number;
}
export function disposalAllowed(f: DisposalFacts) {
  return (
    f.enabled === true &&
    f.available === true &&
    f.hold === false &&
    !!f.expected &&
    f.generation === f.expected &&
    Number.isFinite(f.now) &&
    Number.isFinite(f.due) &&
    f.now >= f.due &&
    [1, 2].includes(f.destinations) &&
    f.attempts.length === 4 &&
    f.attempts.every((count) => count === f.destinations)
  );
}
export const historyExpiry = (closedAt: number) => closedAt + 30 * day;
export const backupExpiry = (originalCreatedAt: number) =>
  originalCreatedAt + 30 * day;
export function exclusionExpiry(
  disposedAt: number,
  affectedOriginals: number[] | null,
) {
  if (
    !Number.isFinite(disposedAt) ||
    !affectedOriginals ||
    affectedOriginals.some((t) => !Number.isFinite(t) || t > disposedAt)
  )
    return null;
  const last = affectedOriginals.reduce(
    (max, t) => Math.max(max, backupExpiry(t)),
    disposedAt,
  );
  return last + 30 * day;
}
