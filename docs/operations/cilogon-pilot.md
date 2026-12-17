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
  is same-origin POST with the browser's Origin. It revokes the matching
  session and clears its cookie; with no active session it can still cancel
  a login for the supplied browser-binding cookie without clearing a newer
  session cookie. Use the exact route spelling, with no trailing slash.
- Passive `GET /api/v1/me` is read-only for session purposes and returns a
  nonsecret `sessionContext` UUID for the authenticated session (not a token).
  All `/me/*` private calls and logout with a valid cookie must send that
  exact value as `X-Learning-Hub-Session`. Missing or mismatched context returns
  `409` with no-store and `X-Learning-Hub-Session-Mismatch: 1` before any learner
  operation or logout side effect. Other conflicts never set that header.
  Clear stale client state; never auto-retry a stale mutation under a new context.
- Send `X-Learning-Hub-Activity: 1`
  only on foreground bookmark and personal-path GETs while using My Learning.
  Do not set it for polling, prefetch, probes, or ordinary catalog browsing.
  Successful learner writes count; invalid input and unauthorized responses do
  not. The database never extends an expired/revoked session or moves its
  absolute expiry. Requests authorized before a deadline/revocation may finish;
  a failed post-handler touch does not roll back a committed learner write.
- Eligibility uses a signature-checked CILogon ID token and TLS UserInfo whose
  subject matches the token. Only the exact UCSD IdP is accepted; affiliation
  and email claims do not affect eligibility. Request
  `openid org.cilogon.userinfo email`; the optional email from CILogon is shown
  privately in My Learning, never used to link accounts or assign roles. New
  accounts are linked by issuer and subject only, with opaque usernames and
  the database's LEARNER default.
  Legacy password accounts are never auto-linked, even if an email matches.
  The pilot cannot issue or use sessions for elevated roles.
- Account responses are no-store and no-referrer. Disable/redact proxy,
  application, and tracing logs for callback query strings, Cookie/Set-Cookie,
  authorization headers and SQL parameters. Never log provider errors or
  tokens. Limit login/callback requests at the public edge without logging
  queries. The per-process login/callback ceilings (120/240 per minute) are
  backstops, not a distributed or per-client limiter. Successful login starts
  clean at most 100 expired attempts; when there is no login traffic, the last
  expired attempts can remain until the next start or operator cleanup.
- Callback claims an attempt once, exchanges at CILogon outside any database
  transaction, then deletes the consumed attempt and mints the session in one
  transaction. Logout cancels pending and consumed attempts and revokes
  sessions for the supplied and authenticated browser bindings under the same
  database locks. A delayed callback response may still set a cookie after
  logout if finalize committed first, but that token has already been revoked.
  The HttpOnly binding is reused across starts and retained across callbacks;
  it does not authenticate requests. Cancellation is scoped to bindings
  observable in the logout request, not a different browser or a concurrent
  first login response that has not supplied its distinct binding yet.

## Database and operator procedure

### December 7 integration candidate

This branch integrates the learner pilot with the current public bug-report
release. It is not approved for production. Keep `ENABLE_ACCOUNTS=false` on
public services and enable it only on the isolated private pilot.

The reviewed migration set includes `CreateBugReports1794528000000` as well as
the pilot and learner-profile migrations. A public database upgraded later
will record bug reports before the pilot/profile migrations; a fresh database
will record them in timestamp order. Do not reorder or rewrite applied ledger
rows to match a fresh database. Ingestion must accept the exact reviewed
sequences and continue to deny access to profiles, sessions, and reports.

Apply the insert-only bug-report grant from the updated pilot runtime grant
script after all tables exist. The private runtime must still be unable to
read, edit, or delete reports. Do not reuse the public runtime or owner login.

The local rehearsal uses disposable PostgreSQL 16.15/pgvector 0.8.2 and pinned
Linux Node 22.23.5. It covers the actual combined schema, preservation of
pre-existing reports, profile and path access, logout, and invalid OIDC tokens.
The Train SSH jump was unavailable during integration; its current pilot
containers, database, grants, proxy, client registration, and secrets still
require a read-only preflight before updating that pilot. Do not run an old
pilot updater against these images or apply migrations to production.

Production-only npm audits are clean for both candidates. Newman's vulnerable
Postman sandbox chain has been removed, not overridden or downgraded. All 20
public collection requests now have Jest/Supertest contracts, including a
collection-drift guard and an accounts-off check. The collection itself is
unchanged. The legacy npm alias and required CI check name are retained.

The full tooling audits are not clean: the frontend retains 26 moderate
findings; the Gateway retains 27 moderate findings, with no high or critical
findings in either candidate. These remaining findings and the unperformed
real UCSD/Duo acceptance prevent this candidate from being treated as a
production security sign-off.

The local profile candidate also requires the additive
`CreateLearnerProfiles1794009600000` migration and
`docs/operations/cilogon-profile-runtime-grants.sql` with the same restricted
runtime role. Apply both to the disposable database before starting accounts.
Review ingestion ledger compatibility and the new profile grants before any
production migration. Do not use application rollback to drop profile rows.

1. On an approved restored copy, confirm the expected production baseline ledger
   and compare protected-table row counts before and after. Use the release's
   normal owner/migration credential, not the Gateway runtime identity.
   `npm run migration:show` should show only the reviewed pending migrations
   on the prepared UX baseline: `CilogonPilot1793952000000` and, for the
   profile candidate, `CreateLearnerProfiles1794009600000`.
2. Apply `npm run migration:run` with the reviewed release code. Verify the
   exact replacement ledger name and timestamp `1793952000000`. Do **not** apply
   `CILogonUpdate1791955721334`. Unexpected prior CILogon schema/ledger must be
   reconciled separately; do not drop or rename data to make the check pass.
   The replacement preserves users, password hashes, challenges, sessions,
   personal paths, bookmarks, and feedback. Legacy session rows remain but do
   not authenticate in this pilot. The same release migration adds
   `auth_sessions.browser_binding_hash` (nullable for legacy rows), a binding
   consistency constraint and index, and `oidc_login_transactions.consumed_at`
   plus a binding index. It refuses any non-owner table or column ACL on the
   three newly created auth tables before runtime/operator grants. Review
   migration locks and schedule a bounded maintenance window.
3. Create a fresh dedicated login with no memberships, ownership, elevated
   attributes, or prior ACLs; provision its password outside shell history.
   Run as the object owner:
   `psql -X -v ON_ERROR_STOP=1 -v runtime_role=<login> -f docs/operations/cilogon-pilot-runtime-grants.sql`.
   The script adds the explicit catalog, feedback and pilot privileges and
   checks effective protected privileges, including those inherited from
   PUBLIC. Only `username` is insertable on `users`; no user column is
   updatable by runtime, and the password hash is not readable. Existing
   runtime roles, ingestion, and the database's PUBLIC/TEMP policy are not
   modified. The script and Gateway startup both reject effective database
   TEMPORARY/CREATE (including via PUBLIC), schema CREATE, a users.role
   default other than LEARNER, and deviations from the expected protected
   table and column permissions. Coordinate
   inherited TEMP mitigation and approved operator ACLs separately before
   rollout. In the actual running process, verify its database identity
   and repeat the negative privilege probes as that login. Do not supply an
   owner credential to Gateway.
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

The HTTPS fixture needs the OpenSSL CLI on PATH (tested with 3.2). It generates a one-day test certificate for learning-hub.example.test in memory; the client trusts it only for the test. No trust-store change, external DNS or provider interaction is needed.

For the full collection rehearsal, set PILOT_CATALOG_TEST to the exact VALIDATED snapshot ID in this disposable database before running the pilot suite. Use an isolated copy with no other consumers. The test temporarily marks the candidate active, saves against fictional owners and curated paths and restores the fixture snapshot in a finally block. Destroy the copy after use. Omit the variable for the small fixture; that does not prove full traversal.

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
# Disposable fixture only. Production PUBLIC/TEMP mitigation is coordinated separately.
docker exec cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v ON_ERROR_STOP=1 -c "REVOKE TEMPORARY ON DATABASE cilogon_pilot_test FROM PUBLIC;"
Get-Content -Raw docs/operations/cilogon-pilot-runtime-grants.sql | docker exec -i cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v runtime_role=cilogon_pilot_runtime -f -
Get-Content -Raw docs/operations/cilogon-profile-runtime-grants.sql | docker exec -i cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v runtime_role=cilogon_pilot_runtime -f -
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
