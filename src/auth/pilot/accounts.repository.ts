import { Injectable, type OnModuleInit } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import type { UserResponseDto } from '../../users/dto/user-response.dto';
import { requireEpoch, ucsdIdp } from './institution-policy';
import type { PilotIdentity } from './cilogon.service';
import { normalizeName, validName } from '../../my-learning/vocabulary';

interface LoginAttempt {
  nonce: string;
  pkceVerifier: string;
}

interface ActiveSession extends UserResponseDto {
  policyEpoch: string;
  sessionContext: string;
  browserBindingHash: string;
}

function lockBrowser(
  db: EntityManager,
  browserBindingHash: string,
): Promise<unknown> {
  return db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 2))', [
    browserBindingHash,
  ]);
}

@Injectable()
export class AccountsRepository implements OnModuleInit {
  constructor(private readonly database: DataSource) {}

  async onModuleInit(): Promise<void> {
    const rows: { ready: boolean }[] = await this.database.query(`
      SELECT public.cilogon_pilot_runtime_ready(current_user) AS ready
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
    await this.database.transaction('READ COMMITTED', async (db) => {
      const epoch = await requireEpoch(db);
      await lockBrowser(db, browserBindingHash);
      await db.query(
        `
        INSERT INTO public.oidc_login_transactions
          (state_hash, browser_binding_hash, nonce, pkce_verifier, expires_at,policy_epoch)
        VALUES ($1, $2, $3, $4, clock_timestamp() + interval '10 minutes',$5)
      `,
        [
          stateHash,
          browserBindingHash,
          attempt.nonce,
          attempt.pkceVerifier,
          epoch,
        ],
      );
    });
    // Register before unrelated I/O so logout can cancel this attempt while
    // cleanup or the provider is still pending. Cleanup takes no browser lock.
    await this.database.query(`
        WITH cleanup AS MATERIALIZED (
          SELECT pg_try_advisory_xact_lock(19642, 1) AS acquired
        )
        DELETE FROM public.oidc_login_transactions WHERE state_hash IN (
          SELECT state_hash FROM public.oidc_login_transactions CROSS JOIN cleanup
          WHERE cleanup.acquired AND expires_at <= statement_timestamp()
          ORDER BY expires_at LIMIT 100
        )
    `);
  }

  async consumeAttempt(
    stateHash: string,
    browserBindingHash: string,
  ): Promise<LoginAttempt | undefined> {
    const rows: LoginAttempt[] = await this.database.query(
      `
      WITH consumed AS (
        UPDATE public.oidc_login_transactions SET consumed_at = clock_timestamp()
        WHERE state_hash = $1 AND browser_binding_hash = $2
          AND policy_epoch = (SELECT epoch FROM public.pilot_policy WHERE enabled)
          AND consumed_at IS NULL AND expires_at > clock_timestamp()
        RETURNING nonce, pkce_verifier AS "pkceVerifier"
      ) SELECT * FROM consumed
    `,
      [stateHash, browserBindingHash],
    );
    return rows[0];
  }

  establishSession(
    stateHash: string,
    browserBindingHash: string,
    identity: PilotIdentity,
    tokenHash: string,
  ): Promise<Date | undefined> {
    return this.database.transaction('READ COMMITTED', async (db) => {
      if (identity.institution !== ucsdIdp) return undefined;
      // Logout takes the same lock. If it wins, the consumed row is gone;
      // if finalize wins, logout can see the committed, binding-linked session.
      const epoch = await requireEpoch(db);
      await lockBrowser(db, browserBindingHash);
      // Serialize first logins for an issuer/subject, not by email or affiliation.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        JSON.stringify([identity.issuer, identity.subject]),
      ]);
      const finalized: { state_hash: string }[] = await db.query(
        `
        WITH finalized AS (
          DELETE FROM public.oidc_login_transactions
          WHERE state_hash = $1 AND browser_binding_hash = $2
            AND policy_epoch=$3 AND consumed_at IS NOT NULL AND expires_at > clock_timestamp()
          RETURNING state_hash
        ) SELECT * FROM finalized
        `,
        [stateHash, browserBindingHash, epoch],
      );
      if (!finalized.length) return undefined;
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
        INSERT INTO public.auth_sessions
          (user_id, token_hash, expires_at, idle_expires_at, last_seen_at, browser_binding_hash,policy_epoch,institution)
        SELECT u.id, $2, ts + interval '24 hours', ts + interval '2 hours', ts, $3,$4,$5
        FROM timing CROSS JOIN public.users u WHERE u.id = $1 AND u.role = 'LEARNER'
        RETURNING expires_at
      `,
        [userId, tokenHash, browserBindingHash, epoch, identity.institution],
      );
      const expiresAt = sessions[0]?.expires_at;
      if (!expiresAt) return undefined;
      await db.query(
        `INSERT INTO public.learner_profiles AS p (user_id, email,cycle_start,cycle_generation)
         VALUES ($1,$2,clock_timestamp(),gen_random_uuid())
         ON CONFLICT (user_id) DO UPDATE SET email=EXCLUDED.email,
         revision=p.revision+CASE WHEN p.email IS DISTINCT FROM EXCLUDED.email THEN 1 ELSE 0 END,
         cycle_start=EXCLUDED.cycle_start,cycle_generation=EXCLUDED.cycle_generation`,
        [userId, identity.email ?? null],
      );
      return expiresAt;
    });
  }

  async setupComplete(id: string): Promise<boolean> {
    const rows: { display_name: string | null }[] = await this.database.query(
      'SELECT display_name FROM public.learner_profiles WHERE user_id=$1 AND setup_completed_at IS NOT NULL',
      [id],
    );
    return validName(normalizeName(rows[0]?.display_name ?? ''));
  }

  async findSession(tokenHash: string): Promise<ActiveSession | undefined> {
    const rows: ActiveSession[] = await this.database.query(
      `
      SELECT u.id, u.username, u.email, u.role, s.id AS "sessionContext",
        s.browser_binding_hash AS "browserBindingHash", s.policy_epoch AS "policyEpoch"
      FROM public.auth_sessions s JOIN public.users u ON u.id = s.user_id
      JOIN public.pilot_policy policy ON policy.enabled AND policy.epoch=s.policy_epoch
      WHERE s.institution=$2 AND s.token_hash = $1 AND s.revoked_at IS NULL AND u.role = 'LEARNER'
        AND s.expires_at > statement_timestamp() AND s.idle_expires_at > statement_timestamp()
    `,
      [tokenHash, ucsdIdp],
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
      FROM timing,public.pilot_policy p WHERE p.enabled AND s.policy_epoch=p.epoch AND s.institution=$2 AND s.id = timing.id AND s.revoked_at IS NULL
        AND s.expires_at > timing.ts AND s.idle_expires_at > timing.ts
    `,
      [tokenHash, ucsdIdp],
    );
  }

  async cancelBrowserLogin(
    sessionBinding: string | undefined,
    cookieBinding: string | null,
  ): Promise<void> {
    const bindings = [
      ...new Set(
        [sessionBinding, cookieBinding].filter((binding): binding is string =>
          Boolean(binding),
        ),
      ),
    ].sort();
    if (!bindings.length) return;
    await this.database.transaction('READ COMMITTED', async (db) => {
      for (const binding of bindings) await lockBrowser(db, binding);
      await db.query(
        `
        DELETE FROM public.oidc_login_transactions WHERE browser_binding_hash = ANY($1::text[])
      `,
        [bindings],
      );
      await db.query(
        `
        UPDATE public.auth_sessions SET revoked_at = clock_timestamp()
        WHERE browser_binding_hash = ANY($1::text[]) AND revoked_at IS NULL
      `,
        [bindings],
      );
    });
  }
}
