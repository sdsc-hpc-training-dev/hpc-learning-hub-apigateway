# Private lifecycle rehearsal

Scope: Spec 008, R1–R5. Only a disposable PostgreSQL server, fake dates, fake principals and an injected mail sink. No web route, startup hook, mail adapter, timer installation, remote credential or deployment is provided. The worker defaults to off. Never run this setup against a shared cluster or Train. The register and application share a temporary test cluster here, not a real failure boundary.

## Reproduce

Follow [local pilot setup](cilogon-pilot.md) through the synthetic login environment with an empty application database and all 14 migrations. Use PostgreSQL 16.15 with pgvector 0.8.2 for combined importer checks. Before starting any tests, create these additional isolated fixtures from the Gateway checkout in PowerShell:

```powershell
docker exec cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v ON_ERROR_STOP=1 -c "CREATE ROLE pilot_notice_dispatch LOGIN PASSWORD 'local_sink_only'; CREATE ROLE pilot_account_disposal LOGIN PASSWORD 'local_disposal_only';"
docker exec cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v ON_ERROR_STOP=1 -c "CREATE ROLE pilot_fernando LOGIN PASSWORD 'local_approval_only'; CREATE ROLE pilot_sdsc_ops LOGIN PASSWORD 'local_review_only'"
docker exec cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v ON_ERROR_STOP=1 -c "CREATE DATABASE pilot_control_test"
docker exec cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v ON_ERROR_STOP=1 -c "CREATE DATABASE pilot_restore_test TEMPLATE cilogon_pilot_test"
docker exec cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v ON_ERROR_STOP=1 -c "CREATE ROLE pilot_reference_reader LOGIN PASSWORD 'local_inventory_only'"
docker exec cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v ON_ERROR_STOP=1 -c "CREATE DATABASE pilot_latest_test TEMPLATE cilogon_pilot_test"
Get-Content -Raw docs/operations/lifecycle-reference.sql | docker exec -i cilogon-pilot-local psql -U postgres -d pilot_latest_test -v ON_ERROR_STOP=1
Get-Content -Raw docs/operations/lifecycle-workers.sql | docker exec -i cilogon-pilot-local psql -U postgres -d cilogon_pilot_test -v ON_ERROR_STOP=1
Get-Content -Raw docs/operations/lifecycle-register.sql | docker exec -i cilogon-pilot-local psql -U postgres -d pilot_control_test -v ON_ERROR_STOP=1
$env:PILOT_CONTROL_TEST='1'
node node_modules/jest/bin/jest.js --runInBand --config ./test/jest-e2e.json --runTestsByPath test/lifecycle-register.e2e-spec.ts test/disposal-recovery.e2e-spec.ts test/cilogon-pilot.e2e-spec.ts
```

The register test clears its own fixture tables. Discard the entire temporary cluster after use. No test login represents a delegation of authority.

## Controls and failure handling

- Supply dedicated non-web connections per job to `runTick`, a separately authenticated control connection to `register`, a stable private HMAC key and idempotent test transport. Never infer permission from an HTTP request or enable either job in the web application. The dispatch principal has no user deletion or disposal-function privilege. The disposal principal does not receive email addresses. Revoke access and stop workers if privilege checks fail.
- Gates start with sign-in unavailable, dispatch and disposal disabled, inventory incomplete and recovery unresolved. Operations can suspend jobs independently. Fernando and SDSC operations can append a reason-coded hold or resolution. Neither can override missing proof or the deadline. A disabled sign-in interval needs an independent incident hold before resumption.
- A dedicated session serializes contact changes and sign-in with the worker. A committed obligation precedes transport. A lookup by opaque key must distinguish absence from an uncertain attempt. Never resend on ambiguity. Confirmed attempts count even on rejected delivery. Review missed windows, stale addresses, incomplete sets or unknown outcomes. Only aggregate totals leave the operator process. Discard a connection after a failed tick.
- Reserve an exclusion independently before removal. Confirm only after commit. A crash between databases leaves a pending reservation. Keep access closed and reconcile against the application disposal receipt; do not infer success or release the exclusion after a timeout. Do not retry with a new generation. Manual cleanup of unresolved reservations is not automated.
- Independently inventory every backup and all dependencies. Copies inherit the original time; incomplete inventory blocks access and purge. A quarantined restore disables sign-in, revokes sessions, removes outstanding logins and proofs, and purges expired reminder history. Use a separate read-only connection to the authoritative latest database. Compare content, not just generation/revision counters: the rehearsal compares sorted row digests in UTC repeatable-read transactions, excluding revoked credentials, cleared proofs and expired history. Freeze writes and hold access closed throughout comparison and review. A digest cannot prove that the source itself is current. Reconcile missing, discarded or newer data before repeating the check. No automatic overwrite, reactivation or release.
- Operations validates the exact digest first; Fernando signs that revision second. Re-inspect immediately before any reopening decision. A changed inventory, stale work, expired point, unconfirmed reservation or changed gates invalidates earlier evidence. A sign-off does not itself reopen the service.

## Outstanding operational gates

No live activation. Require an independent backed-up register, protected control and transport credentials, an audited outage/hold procedure, a current authoritative reconciliation source covering private contents and submissions, physical backup/copy expiry enforcement, timely purge and an approved release procedure. Only an original has `root_copy=true` and no parents. Record all parent IDs of a copy; they must lead to one original with the same original timestamp and affected set. Missing parents, cycles or mixed origins block release. Exercise this with the provider's real backup inventory before enabling recovery. Require SDSC validation, then Fernando's approval for the specific recovery. Keep public sign-in off.
