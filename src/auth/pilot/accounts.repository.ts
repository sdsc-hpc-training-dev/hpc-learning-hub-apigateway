import { Injectable, type OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { UserResponseDto } from '../../users/dto/user-response.dto';
import type { PilotIdentity } from './cilogon.service';

interface LoginAttempt {
  nonce: string;
  pkceVerifier: string;
}

@Injectable()
export class AccountsRepository implements OnModuleInit {
  constructor(private readonly database: DataSource) {}

  async onModuleInit(): Promise<void> {
    const rows: { ready: boolean }[] = await this.database.query(`
      SELECT coalesce(
        has_column_privilege('public.users', 'username', 'INSERT')
        AND NOT has_column_privilege('public.users', 'role', 'INSERT, UPDATE')
        AND NOT has_column_privilege('public.users', 'password_hash', 'SELECT')
        AND NOT has_table_privilege('public.users', 'DELETE, TRUNCATE, TRIGGER')
        AND has_column_privilege('public.auth_sessions', 'idle_expires_at', 'UPDATE')
        AND has_table_privilege(to_regclass('public.oidc_login_transactions'), 'DELETE')
        AND has_column_privilege(to_regclass('public.auth_identities'), 'subject', 'INSERT')
        AND to_regclass('public.account_role_audit') IS NOT NULL,
        false
      ) AS ready
    `);
    if (!rows[0]?.ready) {
      throw new Error(
        'Accounts require the pilot migration and restricted runtime grants',
      );
    }
  }

  async startAttempt(
    stateHash: string,
    browserBindingHash: string,
    attempt: LoginAttempt,
  ): Promise<void> {
    await this.database.transaction(async (db) => {
      await db.query(`
        WITH cleanup AS MATERIALIZED (
          SELECT pg_try_advisory_xact_lock(19642, 1) AS acquired
        )
        DELETE FROM public.oidc_login_transactions WHERE state_hash IN (
          SELECT state_hash FROM public.oidc_login_transactions CROSS JOIN cleanup
          WHERE cleanup.acquired AND expires_at <= statement_timestamp()
          ORDER BY expires_at LIMIT 100
        )
      `);
      await db.query(
        `
        INSERT INTO public.oidc_login_transactions
          (state_hash, browser_binding_hash, nonce, pkce_verifier, expires_at)
        VALUES ($1, $2, $3, $4, clock_timestamp() + interval '10 minutes')
      `,
        [stateHash, browserBindingHash, attempt.nonce, attempt.pkceVerifier],
      );
    });
  }

  async consumeAttempt(
    stateHash: string,
    browserBindingHash: string,
  ): Promise<LoginAttempt | undefined> {
    const rows: LoginAttempt[] = await this.database.query(
      `
      WITH consumed AS (
        DELETE FROM public.oidc_login_transactions
        WHERE state_hash = $1 AND browser_binding_hash = $2
          AND expires_at > clock_timestamp()
        RETURNING nonce, pkce_verifier AS "pkceVerifier"
      ) SELECT * FROM consumed
    `,
      [stateHash, browserBindingHash],
    );
    return rows[0];
  }

  establishSession(identity: PilotIdentity, tokenHash: string): Promise<Date> {
    return this.database.transaction('READ COMMITTED', async (db) => {
      // Serialize first logins for an issuer/subject, not by email or affiliation.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        JSON.stringify([identity.issuer, identity.subject]),
      ]);
      const linked: { user_id: string }[] = await db.query(
        `
        SELECT user_id FROM public.auth_identities WHERE issuer = $1 AND subject = $2
      `,
        [identity.issuer, identity.subject],
      );
      let userId = linked[0]?.user_id;
      if (!userId) {
        const created: { id: string }[] = await db.query(`
          INSERT INTO public.users (username)
          VALUES ('user_' || replace(gen_random_uuid()::text, '-', ''))
          RETURNING id
        `);
        userId = created[0]!.id;
        await db.query(
          `
          INSERT INTO public.auth_identities (issuer, subject, user_id)
          VALUES ($1, $2, $3)
        `,
          [identity.issuer, identity.subject, userId],
        );
      }
      // This lock is shared with the operator CLI so a role change cannot
      // miss a session being minted concurrently for the same account.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [
        userId,
      ]);
      const sessions: { expires_at: Date }[] = await db.query(
        `
        WITH timing AS (SELECT clock_timestamp() AS ts)
        INSERT INTO public.auth_sessions (user_id, token_hash, expires_at, idle_expires_at, last_seen_at)
        SELECT $1, $2, ts + interval '24 hours', ts + interval '2 hours', ts FROM timing
        RETURNING expires_at
      `,
        [userId, tokenHash],
      );
      return sessions[0]!.expires_at;
    });
  }

  async findSession(tokenHash: string): Promise<UserResponseDto | undefined> {
    const rows: UserResponseDto[] = await this.database.query(
      `
      SELECT u.id, u.username, u.email, u.role
      FROM public.auth_sessions s JOIN public.users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL
        AND s.expires_at > statement_timestamp() AND s.idle_expires_at > statement_timestamp()
    `,
      [tokenHash],
    );
    return rows[0];
  }

  async touchSession(tokenHash: string): Promise<void> {
    // Capture DB time after locking; a request waiting on a lock cannot revive
    // an expired or revoked session, even if it was active at request start.
    await this.database.query(
      `
      WITH locked AS MATERIALIZED (
        SELECT id FROM public.auth_sessions WHERE token_hash = $1 FOR UPDATE
      ), timing AS MATERIALIZED (
        SELECT id, clock_timestamp() AS ts FROM locked
      )
      UPDATE public.auth_sessions s
      SET last_seen_at = timing.ts, idle_expires_at = least(s.expires_at, timing.ts + interval '2 hours')
      FROM timing WHERE s.id = timing.id AND s.revoked_at IS NULL
        AND s.expires_at > timing.ts AND s.idle_expires_at > timing.ts
    `,
      [tokenHash],
    );
  }

  async revokeSession(tokenHash: string): Promise<void> {
    await this.database.query(
      `
      UPDATE public.auth_sessions SET revoked_at = clock_timestamp()
      WHERE token_hash = $1 AND idle_expires_at IS NOT NULL AND revoked_at IS NULL
    `,
      [tokenHash],
    );
  }
}
