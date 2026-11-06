# CILogon accounts pilot

## Configuration and browser contract

- Keep both apps off by default. Set server-side `ENABLE_ACCOUNTS=true` in both
  apps only after acceptance; restart to change it. Leave
  `ENABLE_PRIVATE_FEATURES=false` and AIDA off. Password login, registration,
  and admin APIs are not mounted, regardless of the legacy flag.
- Route `/api/v1` to Gateway on the **same HTTPS origin** that serves the
  frontend. Set Gateway-only `CILOGON_CLIENT_ID`, `CILOGON_CLIENT_SECRET`, and
  `CILOGON_REDIRECT_URI=https://<public-origin>/api/v1/auth/cilogon/callback`.
  Register that exact URI at CILogon, without query or fragment. Gateway
  compares mutation `Origin` to this configured origin, not to forwarded
  headers. Set `NODE_ENV=production` to enforce HTTPS and Secure
  `__Host-` cookies. Do not put provider configuration secrets in frontend
  environment or build assets.
- Login is top-level navigation to `/api/v1/auth/cilogon/login`. A successful
  callback sets an HttpOnly, SameSite=Lax session cookie and redirects to
  `/my-learning`; other outcomes go to `/account?status=denied` or
  `/account?status=unavailable`. There is no client-supplied return URL. Logout
  is same-origin POST with the browser's Origin, revokes the server session,
  and clears the cookie; repeated logout is safe.
- `/me` is read-only for session purposes. Send `X-Learning-Hub-Activity: 1`
  only on foreground bookmark and personal-path GETs while using My Learning.
  Do not set it for polling, prefetch, probes, or ordinary catalog browsing.
  Successful learner writes count; invalid input and unauthorized responses do
  not. The database never extends an expired/revoked session or moves its
  absolute expiry. Requests authorized before a deadline/revocation may finish;
  a failed post-handler touch does not roll back a committed learner write.
- Eligibility uses a signature-checked CILogon ID token and TLS UserInfo whose
  subject matches the token. Only the exact UCSD IdP and an eligible
  `@ucsd.edu` affiliation are accepted. Request only
  `openid org.cilogon.userinfo`. New accounts are linked by issuer and subject
  only, with opaque usernames and null email. Legacy password accounts are
  never auto-linked, even if an email matches.
- Account responses are no-store and no-referrer. Disable/redact proxy,
  application, and tracing logs for callback query strings, Cookie/Set-Cookie,
  authorization headers and SQL parameters. Never log provider errors or
  tokens. Limit login/callback requests at the public edge without logging
  queries. The per-process login/callback ceilings (120/240 per minute) are
  backstops, not a distributed or per-client limiter. Successful login starts
  clean at most 100 expired attempts; when there is no login traffic, the last
  expired attempts can remain until the next start or operator cleanup.

## Database and operator procedure

1. On an approved restored copy, confirm the expected production baseline ledger
   and compare protected-table row counts before and after. Use the release's
   normal owner/migration credential, not the Gateway runtime identity.
   `npm run migration:show` should show only
   `CilogonPilot1793952000000` pending on the prepared UX baseline.
2. Apply `npm run migration:run` with the reviewed release code. Verify the
   exact replacement ledger name and timestamp `1793952000000`. Do **not** apply
   `CILogonUpdate1791955721334`. Unexpected prior CILogon schema/ledger must be
   reconciled separately; do not drop or rename data to make the check pass.
   The replacement preserves users, password hashes, challenges, sessions,
   personal paths, bookmarks, and feedback. Legacy session rows remain but do
   not authenticate in this pilot. Review migration locks and schedule a bounded
   maintenance window.
3. Create a fresh dedicated login with no memberships, ownership, elevated
   attributes, or prior ACLs; provision its password outside shell history.
   Run as the object owner:
   `psql -X -v ON_ERROR_STOP=1 -v runtime_role=<login> -f docs/operations/cilogon-pilot-runtime-grants.sql`.
   The script adds the explicit catalog, feedback and pilot privileges and
   checks effective protected privileges, including those inherited from
   PUBLIC. Only `username` is insertable on `users`; no user column is
   updatable by runtime, and the password hash is not readable. Existing
   runtime roles, ingestion, and the database's PUBLIC/TEMP policy are not
   modified. Review inherited TEMP separately before rollout. In the actual
   running process, verify its database identity and repeat the negative
   privilege probes as that login. Do not supply an owner credential to Gateway.
   A stolen runtime credential still has learner-data and session-write access;
   column grants prevent role assignment, not all forms of account impersonation.
4. Confirm the ingestion worker accepts this exact ledger and preserves the
   new tables and privileges through snapshot promotion. Rehearse with a fresh
   verified backup. Do not roll out until the same-origin proxy, CILogon UCSD
   claim release, and two-user browser flows pass in the approved environment.

For authorized role changes, use an individually attributable operator DB login
with no membership in the runtime role. Grant only schema usage, the following
table/column access, and database connect (adapt `pilot_operator` to its name):

```sql
GRANT USAGE ON SCHEMA public TO pilot_operator;
GRANT SELECT (id, role), UPDATE (role, updated_at) ON public.users TO pilot_operator;
GRANT SELECT (user_id, revoked_at), UPDATE (revoked_at) ON public.auth_sessions TO pilot_operator;
GRANT INSERT (target_user_id, previous_role, new_role, ticket)
  ON public.account_role_audit TO pilot_operator;
```

After building, using the operator environment, run
`npm run account:role -- <target-uuid> LEARNER MAINTAINER <ticket>`. Use an
opaque ticket reference without personal information. The CLI compares the
expected role, updates it, records the role transition and DB login, and revokes
the target's sessions in one transaction. It shares an advisory lock with session
creation. The operator credential is privileged; direct SQL outside the CLI
does not provide its audit/revocation guarantees.

Rollback is flag-off and restart both apps; retain all rows and the migration
ledger. The migration refuses down/revert. Flag-off does not mass-revoke
sessions; before re-enabling after an incident, explicitly decide whether
operators must revoke outstanding sessions and rotate credentials.

## Local acceptance with fake credentials

Use a new disposable, loopback-bound pgvector container and the pinned Node
runtime. The following PowerShell commands use synthetic credentials only:

```powershell
docker run -d --rm --name cilogon-pilot-local --tmpfs /var/lib/postgresql/data -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=local_pilot_owner -e POSTGRES_DB=cilogon_pilot_test pgvector/pgvector:0.8.6-pg17
docker exec cilogon-pilot-local pg_isready -U postgres
$env:DB_HOST='127.0.0.1'
$env:DB_PORT=(docker port cilogon-pilot-local 5432).Split(':')[-1]
$env:DB_DATABASE='cilogon_pilot_test'
$env:DB_USERNAME='postgres'
$env:DB_PASSWORD='local_pilot_owner'
npm run migration:run
docker exec cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v ON_ERROR_STOP=1 -c "CREATE ROLE cilogon_pilot_runtime LOGIN PASSWORD 'local_pilot_runtime'; CREATE ROLE cilogon_pilot_operator LOGIN PASSWORD 'local_pilot_operator';"
Get-Content -Raw docs/operations/cilogon-pilot-runtime-grants.sql | docker exec -i cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v runtime_role=cilogon_pilot_runtime -f -
docker exec cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v ON_ERROR_STOP=1 -c "GRANT USAGE ON SCHEMA public TO cilogon_pilot_operator; GRANT SELECT (id, role), UPDATE (role, updated_at) ON public.users TO cilogon_pilot_operator; GRANT SELECT (user_id, revoked_at), UPDATE (revoked_at) ON public.auth_sessions TO cilogon_pilot_operator; GRANT INSERT (target_user_id, previous_role, new_role, ticket) ON public.account_role_audit TO cilogon_pilot_operator;"
docker exec cilogon-pilot-local psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE cilogon_pilot_migration_test;"

$env:DB_USERNAME='cilogon_pilot_runtime'
$env:DB_PASSWORD='local_pilot_runtime'
$env:ENABLE_ACCOUNTS='false'
npm run test:e2e -- --runInBand --runTestsByPath test/app.e2e-spec.ts

$env:ENABLE_ACCOUNTS='true'
$env:NODE_ENV='production'
$env:CILOGON_CLIENT_ID='local-fake-client'
$env:CILOGON_CLIENT_SECRET='local-fake-secret'
$env:CILOGON_REDIRECT_URI='https://learning-hub.example.test/api/v1/auth/cilogon/callback'
$env:PILOT_TEST_DB='1'
$env:PILOT_TEST_MIGRATION='1'
npm run build
npm run test:e2e -- --runInBand --runTestsByPath test/cilogon-pilot.e2e-spec.ts test/cilogon-migration.e2e-spec.ts

$env:PILOT_TEST_OIDC='1'
$env:NODE_OPTIONS='--experimental-vm-modules'
npm run test:e2e -- --runInBand --runTestsByPath test/cilogon-oidc.e2e-spec.ts
Remove-Item Env:NODE_OPTIONS
docker stop cilogon-pilot-local
```

The auth suites use a fake provider or locally signed tokens; they do not call
CILogon. For the supervised browser smoke, verify one eligible and one denied
UCSD login, then use two eligible users in separate browser profiles to confirm
bookmark/path isolation, logout, foreground activity, and that public browsing
works before, during, and after the pilot. Inspect responses without capturing
authorization codes, cookies, or PII.
