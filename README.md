# HPC Learning Hub API Gateway

NestJS API Gateway for the HPC Learning Hub. The project uses PostgreSQL with
pgvector and TypeORM migrations.

## Prerequisites

- Node.js `22.23.5`
- npm `10.9.9`
- Docker with Docker Compose

## Run locally

### 1. Install dependencies

```bash
npm install
```

### 2. Create the environment file

```bash
cp .env.example .env
```

Update `DB_PASSWORD` in `.env` if needed. The `.env` file is ignored by Git.
The API loads it through NestJS configuration, and database scripts load it
through `dotenv`. Environment values are strings.

### 3. Start PostgreSQL

```bash
docker compose up -d postgres
docker compose ps
```

The PostgreSQL service is ready when its status says `healthy`.

To follow its logs:

```bash
docker compose logs -f postgres
```

### 4. Apply the database migrations

```bash
npm run migration:run
npm run migration:show
```

Applied migrations are marked with `[X]` by `migration:show`.

Migrations are not applied automatically when NestJS starts. Run
`npm run migration:run` whenever you pull a new migration.

### Restore the committed database snapshot

The repository includes a populated PostgreSQL snapshot at
`src/database/snapshots/learning-hub.dump`. Use either the migrations above to
create an empty database or the snapshot to restore the saved catalog. Do not
run migrations before restoring the snapshot because the snapshot already
contains the schema and migration history.

First, confirm that PostgreSQL can read the snapshot:

```bash
docker compose exec -T postgres pg_restore --list \
  < src/database/snapshots/learning-hub.dump \
  | head
```

Then remove the existing database volume, start a fresh PostgreSQL container,
and restore the snapshot:

> **Warning:** `docker compose down --volumes` permanently deletes the current
> local PostgreSQL data.

```bash
docker compose down --volumes
docker compose up -d postgres

docker compose exec -T postgres sh -c \
  'until pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"; do sleep 1; done'

docker compose exec -T postgres sh -c \
  'pg_restore \
    -U "$POSTGRES_USER" \
    -d "$POSTGRES_DB" \
    --no-owner \
    --no-privileges \
    --exit-on-error' \
  < src/database/snapshots/learning-hub.dump

npm run migration:run
npm run migration:show
```

The snapshot contains its own migration history. Apply any newer migrations
after restoring it; all migrations should then be marked with `[X]`. Start NestJS
and verify that the catalog is available:

```bash
npm run start:dev
curl 'http://localhost:3000/api/v1/materials?page=1&pageSize=1'
```

### Replace the committed snapshot

To update the snapshot from the currently running local database:

```bash
docker compose exec -T postgres sh -c \
  'pg_dump \
    -U "$POSTGRES_USER" \
    -d "$POSTGRES_DB" \
    --format=custom \
    --no-owner \
    --no-privileges' \
  > src/database/snapshots/learning-hub.dump
```

Run the `pg_restore --list` validation command above before committing the
replacement snapshot.

### 5. Start NestJS

```bash
npm run start:dev
```

The API uses the `/api/v1` base path. Check the current root endpoint with:

```bash
curl http://localhost:3000/api/v1
```

### Health endpoint

`GET /api/v1/health` is a lightweight process health endpoint. It always
returns HTTP `200` with:

```json
{
  "status": "ok"
}
```

Public catalog and learning-path reads are available at:

```text
GET /api/v1/health
GET /api/v1/materials
GET /api/v1/materials/:materialId
GET /api/v1/materials/:materialId/resources
GET /api/v1/topics
GET /api/v1/tools
GET /api/v1/systems
GET /api/v1/event-series
GET /api/v1/event-series/:seriesId
GET /api/v1/event-editions
GET /api/v1/event-editions/:eventId
GET /api/v1/learning-paths
GET /api/v1/learning-paths/:pathId
```

`GET /api/v1/materials` accepts `search`, `topic`, `tool`, `system`, `eventSeries`,
`eventEdition`, `instructor`, `resourceType`, `page`, and `pageSize` query
parameters. Relationship filters use canonical IDs.

### CILogon accounts

Account routes are disabled by default. Each app opts in at server startup with
`ENABLE_ACCOUNTS=true`. Legacy registration, password login, admin routes, and
AIDA are not mounted. See the [pilot runbook](docs/operations/cilogon-pilot.md)
for configuration, database grants, and local acceptance.

| Endpoint                            | Description                                                                        |
| ----------------------------------- | ---------------------------------------------------------------------------------- |
| `GET /api/v1/auth/cilogon/login`    | Start a same-origin browser sign-in and redirect to CILogon.                       |
| `GET /api/v1/auth/cilogon/callback` | Finish sign-in; redirect to `/my-learning` or a sanitized error.                   |
| `POST /api/v1/auth/logout`          | Revoke the session and clear the cookie; idempotent `204`.                         |
| `GET /api/v1/me`                    | Return `id`, `username`, nullable `email`, `role`, and `sessionContext`, or `401`. |

Account mutations require the exact browser `Origin`. Private learner calls and
logout with a valid session cookie require the matching `X-Learning-Hub-Session`
value from `/me`, or return `409` before acting. Sessions expire after two
idle hours or 24 absolute hours. Only successful learner mutations and successful
private GETs marked with `X-Learning-Hub-Activity: 1` reset the idle timer.
`/me` and public requests never reset it.

### Saved materials

Saved materials are bookmarks and require a session cookie:

| Endpoint                                  | Description                                         |
| ----------------------------------------- | --------------------------------------------------- |
| `GET /api/v1/me/bookmarks`                | List the caller's saved materials; `200`.           |
| `POST /api/v1/me/bookmarks`               | Save an existing catalog material; `201`.           |
| `DELETE /api/v1/me/bookmarks/:materialId` | Remove the caller's bookmark by material ID; `204`. |

POST accepts a canonical material ID, rather than a bookmark UUID:

```json
{
  "materialId": "replace-with-material-id"
}
```

The ID must be a nonblank string of up to 254 characters. POST returns `id`,
`materialId`, and `createdAt`; GET returns an array of the same fields, newest
saves first, or `[]` when none exist. Full catalog material details are available
from `GET /api/v1/materials/:materialId`.

All authenticated roles can manage their own bookmarks. Ownership comes from
the session, and clients cannot supply a user ID. Missing sessions return `401`,
invalid input returns `400`, nonexistent materials return `404` on POST, and
saving the same material twice returns `409`. DELETE returns `204` without a
body even if the caller has no bookmark for that material; it does not remove
another user's bookmark. Removing a bookmark leaves existing personal-path
items intact.

### Personal learning paths

Personal learning paths require a session cookie:

| Endpoint                                   | Description                                       |
| ------------------------------------------ | ------------------------------------------------- |
| `GET /api/v1/me/learning-paths`            | List the caller's paths and ordered items; `200`. |
| `POST /api/v1/me/learning-paths`           | Create a personal path; `201`.                    |
| `GET /api/v1/me/learning-paths/:pathId`    | Retrieve one caller-owned path; `200`.            |
| `PATCH /api/v1/me/learning-paths/:pathId`  | Update fields or replace its items; `200`.        |
| `DELETE /api/v1/me/learning-paths/:pathId` | Delete the path and its items; `204`.             |

Create accepts a nonblank `title` (up to 200 characters), optional `description`
(up to 5000 characters), and optional `items` (up to 1000). Each item contains
an existing `materialId` bookmarked by the caller and a unique, nonnegative
integer `position`; a material can appear only once per path. Empty paths are
allowed. Existing materials from older catalog snapshots can still be referenced
when bookmarked.

PATCH preserves omitted fields, replaces the entire item list when `items` is
supplied, and accepts `items: []` or `description: null` to clear those fields.
An empty PATCH body is rejected. Ownership always comes from the session;
missing or non-owned paths return `404`. Create returns `201`, reads and updates
return `200`, and delete returns `204` without a body. See the
[authentication design](docs/local-authentication-and-authorization-design.md)
for example payloads.

Create and item replacement validate every supplied material against the
caller's bookmarks and the catalog. Unbookmarked materials return `400`, and a
rejected replacement leaves the path unchanged. After removing a bookmark,
title or description changes still work when `items` is omitted, but resubmitting
that material in `items` requires bookmarking it again.

List returns `[]` when the caller has no paths. Each path contains `id`, `title`,
`description`, `createdAt`, `updatedAt`, and `items` ordered by `position`.
List order is most recently updated first. All authenticated roles can manage
their own paths; administrator access does not grant access to other users' paths.
Invalid path UUIDs return `400`. Deleting a path also removes its items.

## Inspect PostgreSQL

Open a PostgreSQL prompt inside the container:

```bash
docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

Useful commands inside `psql`:

```sql
\conninfo
\dt public.*
\d+ catalog_snapshots
\dx
SELECT * FROM migrations ORDER BY timestamp;
\q
```

## Run checks

```bash
# Unit tests
npm test

# Unit tests with coverage thresholds
npm run test:cov

# Formatting, linting, and type checking
npm run format:check
npm run lint:check
npm run typecheck

# Build the application
npm run build

# Duplication and unused-code checks
npm run duplicates:check
npm run unused:check
```

Run the production build after `npm run build`:

```bash
npm run start:prod
```

### Public API contract tests

With PostgreSQL running, migrations applied, and a populated catalog, run:

```bash
npm run test:api
```

This starts an in-process Gateway and checks all 20 public requests from the
Postman collection using Jest/Supertest, with accounts and private features off.
No separately running Gateway or account fixtures are needed. The collection
remains available for manual Postman use; a hash and request inventory check
detect changes that need to be reflected in the contract tests.

Newman was removed because its pinned sandbox dependencies have unresolved
security advisories. `npm run newman:run` remains a compatibility alias for
`test:api`; it no longer executes Newman or accepts Newman-specific arguments.
The CI job retains its historical **Newman Tests** required-check name.
The collection's old private/admin folders are historical. Current account and
two-user isolation checks are in the [pilot runbook](docs/operations/cilogon-pilot.md).

## Stop the local services

Stop PostgreSQL while preserving its data:

```bash
docker compose stop postgres
```

Start it again later with `docker compose start postgres`.

## Development workflow

Create feature branches from `dev` and open feature pull requests back into
`dev`. See [.github/GITFLOW.md](.github/GITFLOW.md) for the complete workflow.

## Architecture documentation

- [NestJS module architecture](docs/architecture/nestjs-modules.md)
- [Local authentication and authorization](docs/local-authentication-and-authorization-design.md)
- [Persistence class diagram](docs/sdsc-learning-hub-persistence-class-diagram.md)
- [Implementation brief](docs/intern-implementation-brief.md)
- [System contracts](docs/contracts/agent-entrypoint.md)
- [Ingestion worker specification](docs/specs/ingestion-worker.md)
