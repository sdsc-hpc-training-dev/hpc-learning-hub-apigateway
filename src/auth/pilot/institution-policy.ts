import { UnauthorizedException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

export const ucsdIdp = 'urn:mace:incommon:ucsd.edu';

// Policy rotation takes the exclusive counterpart in its trigger. Never hold
// this transaction open across discovery, token exchange or mail delivery.
export async function requireEpoch(db: EntityManager): Promise<string> {
  await db.query('SELECT pg_advisory_xact_lock_shared(19642,2)');
  const rows: { epoch: string }[] = await db.query(
    'SELECT epoch FROM public.pilot_policy WHERE singleton AND enabled',
  );
  if (!rows[0]?.epoch) throw new UnauthorizedException();
  return rows[0].epoch;
}

// A disable/reopen can happen between the HTTP guard and the write lock.
export async function requireAdmittedEpoch(
  db: EntityManager,
  expected: string | undefined,
) {
  const current = await requireEpoch(db);
  if (current !== expected) throw new UnauthorizedException();
}
