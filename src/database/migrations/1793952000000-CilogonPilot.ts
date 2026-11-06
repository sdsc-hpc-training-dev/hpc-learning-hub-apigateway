import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CilogonPilot1793952000000 implements MigrationInterface {
  name = 'CilogonPilot1793952000000';

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM public.migrations
                   WHERE name = 'CILogonUpdate1791955721334' OR timestamp = 1791955721334)
          OR to_regclass('public.auth_identities') IS NOT NULL
          OR to_regclass('public.oidc_login_transactions') IS NOT NULL
          OR to_regclass('public.account_role_audit') IS NOT NULL
          OR NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'users'
              AND column_name = 'password_hash' AND data_type = 'text' AND is_nullable = 'NO'
          )
          OR EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND (
              (table_name = 'users' AND column_name IN ('last_login_at', 'display_name'))
              OR (table_name = 'auth_sessions' AND column_name = 'idle_expires_at')
            )
          )
        THEN
          RAISE EXCEPTION 'Unexpected pre-pilot schema; stop and reconcile before rollout';
        END IF;
      END $$;

      ALTER TABLE public.users
        ALTER COLUMN password_hash DROP NOT NULL,
        ALTER COLUMN email DROP NOT NULL,
        ALTER COLUMN role SET DEFAULT 'LEARNER'::public.user_role_enum;

      -- NULL identifies existing password sessions, which never authenticate in the pilot.
      ALTER TABLE public.auth_sessions ADD COLUMN idle_expires_at timestamptz;

      CREATE TABLE public.auth_identities (
        issuer text NOT NULL,
        subject text NOT NULL,
        user_id uuid NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE RESTRICT,
        PRIMARY KEY (issuer, subject)
      );
      CREATE TABLE public.oidc_login_transactions (
        state_hash text PRIMARY KEY,
        browser_binding_hash text NOT NULL,
        nonce text NOT NULL,
        pkce_verifier text NOT NULL,
        expires_at timestamptz NOT NULL
      );
      CREATE INDEX oidc_login_transactions_expiry ON public.oidc_login_transactions (expires_at);

      CREATE TABLE public.account_role_audit (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        target_user_id uuid NOT NULL,
        previous_role public.user_role_enum NOT NULL,
        new_role public.user_role_enum NOT NULL,
        ticket text NOT NULL,
        operator_login text NOT NULL DEFAULT session_user,
        changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
    `);
  }

  down(): Promise<void> {
    return Promise.reject(
      new Error(
        'CILogon pilot rollback is flag-off; refusing to discard account or audit data',
      ),
    );
  }
}
