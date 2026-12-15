import 'dotenv/config';
import { isUUID } from 'class-validator';
import { Client } from 'pg';
import { UserRole } from './entities/user.entity';

interface RoleChange {
  userId: string;
  expected: UserRole;
  replacement: UserRole;
  ticket: string;
}

export function parseRoleChange(args: string[]): RoleChange {
  const [userId, expected, replacement, ticket] = args;
  const isRole = (value: string | undefined): value is UserRole =>
    Object.values(UserRole).some((role) => role === value);
  if (
    args.length !== 4 ||
    !userId ||
    !isUUID(userId) ||
    !isRole(expected) ||
    !isRole(replacement) ||
    expected === replacement ||
    !ticket ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,79}$/.test(ticket)
  ) {
    throw new Error(
      'Usage: node dist/database/account-role.js <target UUID> <expected role> <new role> <ticket>',
    );
  }
  return { userId: userId.toLowerCase(), expected, replacement, ticket };
}

export async function changeRole(
  client: InstanceType<typeof Client>,
  input: RoleChange,
): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '10s'");
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 1))',
      [input.userId],
    );
    const updated = (await client.query(
      `
      UPDATE public.users SET role = $3, updated_at = clock_timestamp()
      WHERE id = $1 AND role = $2
    `,
      [input.userId, input.expected, input.replacement],
    )) as { rowCount: number };
    if (updated.rowCount !== 1)
      throw new Error('Target UUID or expected role did not match');
    await client.query(
      `
      INSERT INTO public.account_role_audit (target_user_id, previous_role, new_role, ticket)
      VALUES ($1, $2, $3, $4)
    `,
      [input.userId, input.expected, input.replacement, input.ticket],
    );
    await client.query(
      `
      UPDATE public.auth_sessions SET revoked_at = clock_timestamp()
      WHERE user_id = $1 AND revoked_at IS NULL
    `,
      [input.userId],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main(): Promise<void> {
  let input: RoleChange;
  try {
    input = parseRoleChange(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
    return;
  }
  try {
    const { parseDatabasePort, parseDatabaseSslMode, requireDatabaseSetting } =
      await import('./data-source.js');
    const client = new Client({
      host: process.env.DB_HOST ?? 'localhost',
      port: parseDatabasePort(process.env.DB_PORT),
      user: requireDatabaseSetting('DB_USERNAME', process.env.DB_USERNAME),
      password: requireDatabaseSetting('DB_PASSWORD', process.env.DB_PASSWORD),
      database: requireDatabaseSetting('DB_DATABASE', process.env.DB_DATABASE),
      ssl: parseDatabaseSslMode(process.env.DB_SSL_MODE),
      connectionTimeoutMillis: 5_000,
    });
    await client.connect();
    try {
      await changeRole(client, input);
    } finally {
      await client.end();
    }
    process.stdout.write('Role change audited and sessions revoked.\n');
  } catch {
    process.stderr.write(
      'Role change not confirmed; verify the expected role and audit before retrying.\n',
    );
    process.exitCode = 1;
  }
}

if (require.main === module) void main();
