/* eslint-disable max-lines-per-function -- Keep the end-to-end sequences and fixture scope visible together. */
import {
  type INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { Client } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { AccountsRepository } from '../src/auth/pilot/accounts.repository';
import { tokenHash } from '../src/auth/pilot/browser-policy';
import {
  cilogonIssuer,
  CilogonClientService,
  requireUcsdIdentity,
} from '../src/auth/pilot/cilogon.service';
import { HttpExceptionFilter } from '../src/common/filters/http-exception-filter';

const run = process.env.PILOT_TEST_DB === '1' ? describe : describe.skip;
const origin = 'https://learning-hub.example.test';
const prefix = '/api/v1';
const callback = `${prefix}/auth/cilogon/callback`;
const activity = 'X-Learning-Hub-Activity';
const fixture = randomUUID();
const identity = `pilot-test-${fixture}`;

function cookie(response: request.Response, name: string): string {
  const cookies = response.headers['set-cookie'] as unknown as string[];
  const value = cookies.find((entry) => entry.startsWith(`${name}=`));
  expect(value).toMatch(/HttpOnly; Secure; SameSite=Lax/);
  expect(value).toContain('Path=/');
  return value!.split(';')[0]!;
}

run('CILogon pilot with the restricted database login', () => {
  let app: INestApplication<App>;
  let owner: InstanceType<typeof Client>;
  let runtime: InstanceType<typeof Client>;
  const api = () => request(app.getHttpServer());

  beforeAll(async () => {
    if (
      process.env.DB_HOST !== '127.0.0.1' ||
      process.env.DB_DATABASE !== 'cilogon_pilot_test' ||
      process.env.DB_USERNAME !== 'cilogon_pilot_runtime' ||
      process.env.ENABLE_ACCOUNTS !== 'true' ||
      process.env.NODE_ENV !== 'production' ||
      process.env.CILOGON_REDIRECT_URI !== origin + callback
    )
      throw new Error(
        'This suite requires the documented disposable local fixture',
      );

    const connection = {
      host: '127.0.0.1',
      port: Number(process.env.DB_PORT),
      database: 'cilogon_pilot_test',
    };
    owner = new Client({
      ...connection,
      user: 'postgres',
      password: 'local_pilot_owner',
    });
    runtime = new Client({
      ...connection,
      user: 'cilogon_pilot_runtime',
      password: 'local_pilot_runtime',
    });
    await owner.connect();
    await runtime.connect();
    await owner.query(
      `
      INSERT INTO public.catalog_snapshots
        (id, schema_version, bucket_object_key, object_sha256, file_checksums, entity_counts, relationship_counts, status)
      VALUES ($1, 'test', $1, 'test', '{}', '{}', '{}', 'RECEIVED')
    `,
      [fixture],
    );
    await owner.query(
      "INSERT INTO public.training_materials (id, snapshot_id, title) VALUES ($1, $1, 'Pilot fixture')",
      [fixture],
    );
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CilogonClientService)
      .useValue({
        buildLoginUrl: ({ state }: { state: string }) =>
          new URL(`https://cilogon.org/authorize?state=${state}`),
        exchangeCode: (url: URL) => {
          const code = url.searchParams.get('code');
          if (code === 'outage')
            throw new Error('internal test provider detail');
          if (!code) throw new UnauthorizedException();
          const sub = `${identity}/${code}`;
          return requireUcsdIdentity(
            { iss: cilogonIssuer, sub },
            {
              sub,
              idp: 'urn:mace:incommon:ucsd.edu',
              affiliation:
                code === 'alum'
                  ? 'alum@ucsd.edu'
                  : 'staff@ucsd.edu;member@ucsd.edu',
            },
          );
        },
      })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await owner?.end();
    await runtime?.end();
  });

  async function start(code: string) {
    const response = await api()
      .get(`${prefix}/auth/cilogon/login`)
      .set('Sec-Fetch-Site', 'same-origin')
      .expect('Cache-Control', 'private, no-store')
      .expect(303);
    const state = new URL(response.get('Location')!).searchParams.get('state')!;
    return {
      binding: cookie(response, '__Host-oidc-login'),
      url: `${callback}?state=${state}&code=${code}&return_to=https://evil.test/`,
    };
  }

  async function signIn(code: string) {
    const { binding, url } = await start(code);
    const response = await api()
      .get(url)
      .set('Cookie', binding)
      .expect('Referrer-Policy', 'no-referrer')
      .expect('Location', '/my-learning')
      .expect(303);
    return cookie(response, '__Host-session');
  }

  async function session(sessionCookie: string) {
    const result = (await owner.query(
      `
      SELECT last_seen_at, idle_expires_at, expires_at, revoked_at FROM public.auth_sessions
      WHERE token_hash = $1
    `,
      [tokenHash(sessionCookie.split('=')[1]!)],
    )) as {
      rows: {
        last_seen_at: Date;
        idle_expires_at: Date;
        expires_at: Date;
        revoked_at: Date | null;
      }[];
    };
    return result.rows[0]!;
  }

  it('preserves anonymous health/catalog/feedback and never mounts retired routes', async () => {
    await api().get(`${prefix}/health`).expect(200);
    await api().get(`${prefix}/materials`).expect(200);
    await api().post(`${prefix}/feedback`).send({ rating: 5 }).expect(201);
    await api()
      .get(`${prefix}/me`)
      .expect('Cache-Control', 'private, no-store')
      .expect(401);
    await api().post(`${prefix}/users`).send({}).expect(404);
    await api().get(`${prefix}/users`).expect(404);
    await api().patch(`${prefix}/users/${fixture}/role`).send({}).expect(404);
    await api().post(`${prefix}/auth/login`).send({}).expect(404);
    await api().post(`${prefix}/auth/verify-login`).send({}).expect(404);
    await api().get(`${prefix}/aida`).expect(404);
  });

  it('binds state to the initiating browser and denies replay, ineligible identity, and outages safely', async () => {
    await api().head(`${prefix}/auth/cilogon/login`).expect(404);
    const attempt = await start('alum');
    await api()
      .get(attempt.url)
      .expect('Location', '/account?status=denied')
      .expect(303);
    const denied = await api()
      .get(attempt.url)
      .set('Cookie', attempt.binding)
      .expect('Location', '/account?status=denied')
      .expect(303);
    expect(denied.text).not.toContain('alum');
    expect(denied.headers['set-cookie']).not.toContainEqual(
      expect.stringContaining('__Host-session='),
    );
    const replay = await api()
      .get(attempt.url)
      .set('Cookie', attempt.binding)
      .expect(303);
    expect(replay.headers['set-cookie']).toBeUndefined();
    const outage = await start('outage');
    await api()
      .get(outage.url)
      .set('Cookie', outage.binding)
      .expect('Location', '/account?status=unavailable')
      .expect(303);
    const accounts = (await owner.query(
      'SELECT user_id FROM public.auth_identities WHERE subject LIKE $1',
      [`${identity}/%`],
    )) as { rows: unknown[] };
    expect(accounts.rows).toHaveLength(0);
  });

  it('cleans at most 100 expired attempts in a login start', async () => {
    await owner.query(
      `
      INSERT INTO public.oidc_login_transactions
        (state_hash, browser_binding_hash, nonce, pkce_verifier, expires_at)
      SELECT $1::text || i, 'fixture', 'fixture', 'fixture', '1900-01-01 00:00:00+00'::timestamptz
      FROM generate_series(1, 101) AS i
    `,
      [fixture],
    );
    await start('cleanup');
    const result = (await owner.query(
      'SELECT count(*)::integer AS count FROM public.oidc_login_transactions WHERE state_hash LIKE $1',
      [`${fixture}%`],
    )) as { rows: { count: number }[] };
    expect(result.rows).toEqual([{ count: 1 }]);
  });

  it('isolates two learners and touches only successful activity on private learner routes', async () => {
    const a = await signIn('alice');
    const b = await signIn('bob');
    const me = await api().get(`${prefix}/me`).set('Cookie', a).expect(200);
    const account = me.body as { id: string; username: string };
    expect(typeof account.id).toBe('string');
    expect(typeof account.username).toBe('string');
    expect(account).toEqual({
      id: account.id,
      username: account.username,
      email: null,
      role: 'LEARNER',
    });
    const first = await session(a);
    expect(first.expires_at.getTime() - first.last_seen_at.getTime()).toBe(
      86_400_000,
    );
    expect(first.idle_expires_at.getTime() - first.last_seen_at.getTime()).toBe(
      7_200_000,
    );
    await api()
      .get(`${prefix}/me`)
      .set('Cookie', a)
      .set(activity, '1')
      .expect(200);
    await api()
      .get(`${prefix}/health`)
      .set('Cookie', a)
      .set(activity, '1')
      .expect(200);
    await api().get(`${prefix}/me/bookmarks`).set('Cookie', a).expect(200, []);
    await api()
      .post(`${prefix}/me/bookmarks`)
      .set('Cookie', a)
      .set('Origin', 'https://other.example.test')
      .send({ materialId: fixture })
      .expect(403);
    await api()
      .post(`${prefix}/me/bookmarks`)
      .set('Cookie', a)
      .set('Origin', origin)
      .send({ materialId: fixture, userId: fixture })
      .expect(400);
    expect(await session(a)).toEqual(first);
    await api()
      .get(`${prefix}/me/bookmarks`)
      .set('Cookie', a)
      .set(activity, '1')
      .expect(200, []);
    const foreground = await session(a);
    expect(foreground.last_seen_at.getTime()).toBeGreaterThan(
      first.last_seen_at.getTime(),
    );
    expect(foreground.expires_at).toEqual(first.expires_at);
    await api()
      .post(`${prefix}/me/bookmarks`)
      .set('Cookie', a)
      .set('Origin', origin)
      .send({ materialId: fixture })
      .expect(201);
    expect((await session(a)).last_seen_at.getTime()).toBeGreaterThan(
      foreground.last_seen_at.getTime(),
    );
    await api()
      .get(`${prefix}/me/bookmarks`)
      .set('Cookie', b)
      .set(activity, '1')
      .expect(200, []);
    await api()
      .delete(`${prefix}/me/bookmarks/${fixture}`)
      .set('Cookie', b)
      .set('Origin', origin)
      .expect(204);
    const bookmarks = await api()
      .get(`${prefix}/me/bookmarks`)
      .set('Cookie', a)
      .expect(200);
    expect(bookmarks.body).toEqual([
      expect.objectContaining({ materialId: fixture }),
    ]);
    const created = await api()
      .post(`${prefix}/me/learning-paths`)
      .set('Cookie', a)
      .set('Origin', origin)
      .send({ title: 'Pilot', items: [{ materialId: fixture, position: 0 }] })
      .expect(201);
    const path = `${prefix}/me/learning-paths/${(created.body as { id: string }).id}`;
    const before = await session(b);
    await api().get(path).set('Cookie', b).set(activity, '1').expect(404);
    await api()
      .patch(path)
      .set('Cookie', b)
      .set('Origin', origin)
      .send({ title: 'Hijack' })
      .expect(404);
    await api().delete(path).set('Cookie', b).set('Origin', origin).expect(404);
    expect(await session(b)).toEqual(before);
    await api()
      .patch(path)
      .set('Cookie', a)
      .set('Origin', origin)
      .send({ title: 'Updated' })
      .expect(200);
    await api().get(path).set('Cookie', a).set(activity, '1').expect(200);
    await api().post(`${prefix}/auth/logout`).set('Cookie', a).expect(403);
    await api()
      .post(`${prefix}/auth/logout`)
      .set('Cookie', a)
      .set('Origin', origin)
      .expect(204);
    await api().get(`${prefix}/me`).set('Cookie', a).expect(401);
    await api().get(`${prefix}/me`).set('Cookie', b).expect(200);
    const repeat = await signIn('alice');
    await api()
      .get(`${prefix}/me`)
      .set('Cookie', repeat)
      .expect(200, me.body as object);
  });

  it.each(['idle_expires_at', 'expires_at'] as const)(
    'cannot renew an expired %s',
    async (column) => {
      const sessionCookie = await signIn(column);
      await owner.query(
        `
      UPDATE public.auth_sessions SET ${column} = clock_timestamp() - interval '1 second' WHERE token_hash = $1
    `,
        [tokenHash(sessionCookie.split('=')[1]!)],
      );
      const expired = await session(sessionCookie);
      await api()
        .get(`${prefix}/me/learning-paths`)
        .set('Cookie', sessionCookie)
        .set(activity, '1')
        .expect(401);
      expect(await session(sessionCookie)).toEqual(expired);
    },
  );

  it('cannot revive an attempt to touch a session that expires while its row is locked', async () => {
    const sessionCookie = await signIn('touch-lock');
    const hash = tokenHash(sessionCookie.split('=')[1]!);
    await owner.query(
      `
      UPDATE public.auth_sessions SET idle_expires_at = clock_timestamp() + interval '400 milliseconds'
      WHERE token_hash = $1
    `,
      [hash],
    );
    const before = await session(sessionCookie);
    await owner.query('BEGIN');
    let touch: Promise<void> | undefined;
    try {
      await owner.query(
        'SELECT id FROM public.auth_sessions WHERE token_hash = $1 FOR UPDATE',
        [hash],
      );
      touch = app.get(AccountsRepository).touchSession(hash);
      await setTimeout(500);
    } finally {
      await owner.query('ROLLBACK');
      await touch;
    }
    expect(await session(sessionCookie)).toEqual(before);
  });

  it('serializes simultaneous first sign-ins for the same verified issuer and subject', async () => {
    const [first, second] = await Promise.all([
      signIn('concurrent'),
      signIn('concurrent'),
    ]);
    const a = await api().get(`${prefix}/me`).set('Cookie', first).expect(200);
    await api()
      .get(`${prefix}/me`)
      .set('Cookie', second)
      .expect(200, a.body as object);
  });

  it('denies runtime role writes and audits operator changes with session revocation', async () => {
    const sessionCookie = await signIn('operator-target');
    const me = await api()
      .get(`${prefix}/me`)
      .set('Cookie', sessionCookie)
      .expect(200);
    const id = (me.body as { id: string }).id;
    await expect(
      runtime.query("UPDATE public.users SET role = 'ADMIN' WHERE id = $1", [
        id,
      ]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      runtime.query(
        "INSERT INTO public.users (username, role) VALUES ('forbidden', 'ADMIN')",
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      runtime.query('SELECT password_hash FROM public.users'),
    ).rejects.toMatchObject({ code: '42501' });
    const cli = (expected: string) =>
      spawnSync(
        process.execPath,
        [
          'dist/database/account-role.js',
          id,
          expected,
          'MAINTAINER',
          'PILOT-TEST',
        ],
        {
          env: {
            ...process.env,
            DB_USERNAME: 'cilogon_pilot_operator',
            DB_PASSWORD: 'local_pilot_operator',
          },
          encoding: 'utf8',
        },
      );
    expect(cli('ADMIN').status).toBe(1);
    expect((await session(sessionCookie)).revoked_at).toBeNull();
    expect(cli('LEARNER').status).toBe(0);
    await api().get(`${prefix}/me`).set('Cookie', sessionCookie).expect(401);
    const audit = (await owner.query(
      `
      SELECT previous_role, new_role, ticket, operator_login FROM public.account_role_audit WHERE target_user_id = $1
    `,
      [id],
    )) as { rows: unknown[] };
    expect(audit.rows).toEqual([
      {
        previous_role: 'LEARNER',
        new_role: 'MAINTAINER',
        ticket: 'PILOT-TEST',
        operator_login: 'cilogon_pilot_operator',
      },
    ]);
  });
});
