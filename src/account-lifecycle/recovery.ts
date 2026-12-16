import { backupExpiry } from './lifecycle';

// Pass original creation times for every ancestor, not the copy timestamps.
export function canRestore(
  now: number,
  originals: number[] | null,
  restored: string[],
  excluded: ReadonlySet<string> | null,
) {
  return !!(
    originals?.length &&
    excluded &&
    Number.isFinite(now) &&
    originals.every(
      (t) => Number.isFinite(t) && t <= now && backupExpiry(t) > now,
    ) &&
    restored.every((generation) => !!generation && !excluded.has(generation))
  );
}
