import type { PoolClient } from 'pg';
import { deadline, reminders } from './lifecycle';
import { evaluateCycle, type Ports } from './worker';

type Job = 'dispatch' | 'disposal';
type Claim = { cycle_generation: string | null; cycle_start: Date | null };
const roles = {
  dispatch: 'pilot_notice_dispatch',
  disposal: 'pilot_account_disposal',
};

async function requirePrincipal(db: PoolClient, job: Job) {
  const { rows } = await db.query<{ allowed: boolean }>(
    `SELECT current_user=$1 AND session_user=current_user AND NOT
       (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
       AND NOT EXISTS(SELECT FROM pg_auth_members WHERE member=pg_roles.oid)
       AND NOT has_any_column_privilege(current_user,'public.personal_learning_paths','SELECT')
       AND NOT has_table_privilege(current_user,'public.training_materials','INSERT,UPDATE,DELETE')
       AND NOT has_table_privilege(current_user,'public.users','DELETE')
       AND has_function_privilege(current_user,'public.dispose_due(uuid,uuid,timestamptz,timestamptz)','EXECUTE')=$2
       AS allowed FROM pg_roles WHERE rolname=current_user`,
    [job === 'dispatch' ? roles.dispatch : roles.disposal, job === 'disposal'],
  );
  if (!rows[0]?.allowed) throw new Error('Invalid lifecycle principal');
}

function due(row: Claim, job: Job, now: number) {
  if (!row.cycle_start) return false;
  if (job === 'disposal') return now >= deadline(row.cycle_start).getTime();
  return reminders(row.cycle_start).some(
    (d) => now >= d.getTime() && now < d.getTime() + 86400000,
  );
}

// One pass per internal timer tick. Use a dedicated connection, never the web pool.
export async function runTick(
  db: PoolClient,
  job: Job,
  ports: Ports,
  enabled = false,
  clock = () => new Date(),
) {
  const totals = {
    due: 0,
    attempted: 0,
    rejected: 0,
    held: 0,
    failed: 0,
    disposed: 0,
    missed: 0,
  };
  if (!enabled) return totals;
  await requirePrincipal(db, job);
  const { rows } = await db.query<Claim>(
    'SELECT cycle_generation,cycle_start FROM public.learner_profiles ORDER BY cycle_start,cycle_generation',
  );
  const scoped: Ports = {
    ...ports,
    controls: async (generation) => {
      const flags = await ports.controls(generation);
      return {
        ...flags,
        dispatch: job === 'dispatch' && flags.dispatch,
        disposal: job === 'disposal' && flags.disposal,
      };
    },
  };
  for (const row of rows) {
    if (!row.cycle_generation || !row.cycle_start) {
      totals.held++;
      continue;
    }
    if (!due(row, job, clock().getTime())) continue;
    totals.due++;
    try {
      const result = await evaluateCycle(
        db,
        row.cycle_generation,
        scoped,
        clock,
        job,
      );
      totals.attempted += result.attempted;
      totals.rejected += result.rejected;
      totals.held += result.held;
      totals.disposed += result.disposed;
      if (result.missed) totals.missed++;
      if (result.disposed) await ports.confirm(row.cycle_generation);
    } catch {
      totals.failed++;
      // Do not reuse this session on a connection or unlock failure.
      break;
    }
  }
  return totals;
}
