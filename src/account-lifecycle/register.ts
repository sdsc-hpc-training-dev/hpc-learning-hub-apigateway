import type { PoolClient } from 'pg';
import type { Ports } from './worker';

// This service has its own backup boundary. Do not supply application credentials.
export function register(
  db: PoolClient,
  job: 'dispatch' | 'disposal',
): Pick<Ports, 'controls' | 'reserve' | 'confirm'> {
  return {
    async controls(generation) {
      const { rows } = await db.query<{
        dispatch: boolean;
        disposal: boolean;
        available: boolean;
        hold: boolean;
        known: boolean;
      }>(
        `SELECT dispatch,disposal,available,inventory_complete AND NOT unresolved AS known,
        COALESCE((SELECT active FROM public.holds WHERE generation=$1 ORDER BY seq DESC LIMIT 1),false) AS hold
        FROM public.gates WHERE singleton AND current_database()='pilot_control_test'
        AND session_user=$2`,
        [
          generation,
          job === 'dispatch'
            ? 'pilot_notice_dispatch'
            : 'pilot_account_disposal',
        ],
      );
      const gate = rows[0];
      if (!gate) throw new Error('Unverified worker register');
      const originals =
        job === 'disposal' && gate.known
          ? (
              await db.query<{ original: Date }>(
                'SELECT original FROM public.backups WHERE $1=ANY(affected)',
                [generation],
              )
            ).rows.map((row) => row.original.getTime())
          : null;
      return { ...gate, originals };
    },
    async reserve(generation, expires) {
      const result = await db.query(
        `INSERT INTO public.exclusions(generation,expires)
        SELECT $1,$2 FROM public.gates WHERE singleton AND disposal AND available AND inventory_complete AND NOT unresolved
          AND NOT COALESCE((SELECT active FROM public.holds WHERE generation=$1 ORDER BY seq DESC LIMIT 1),false)
          AND NOT EXISTS(SELECT FROM public.backups WHERE $1=ANY(affected) AND original+interval '1440 hours'>$2)
          ON CONFLICT DO NOTHING`,
        [generation, new Date(expires)],
      );
      return result.rowCount === 1;
    },
    async confirm(generation) {
      const result = await db.query(
        'UPDATE public.exclusions SET confirmed=true WHERE generation=$1 AND NOT confirmed',
        [generation],
      );
      if (result.rowCount !== 1)
        throw new Error('Unresolved disposal reservation');
    },
  };
}

export async function purgeExclusions(db: PoolClient, now: Date) {
  // Recovery maintenance only. Retain anything unconfirmed or still restorable.
  const result = await db.query(
    `DELETE FROM public.exclusions e USING public.gates g
     WHERE current_database()='pilot_control_test' AND g.singleton AND g.inventory_complete AND NOT g.unresolved
       AND e.confirmed AND e.expires <= LEAST($1,clock_timestamp())
       AND NOT EXISTS(SELECT FROM public.backups b WHERE e.generation=ANY(b.affected)
         AND b.original+interval '1440 hours'>LEAST($1,clock_timestamp()))`,
    [now],
  );
  return result.rowCount;
}
