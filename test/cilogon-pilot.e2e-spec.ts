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
import { Client, Pool } from 'pg';
import { evaluateCycle, type Ports } from '../src/account-lifecycle/worker';
import { deadline, reminders } from '../src/account-lifecycle/lifecycle';
import request from 'supertest';
import type { App } from 'supertest/types';
import { CONFIRMATION_SINK } from '../src/my-learning/learner-profile.controller';
import type { ConfirmationInbox } from '../src/my-learning/confirmation-sink';
import { exerciseBrowser } from './fixtures/collection-browser';
import { pilotProxy } from './fixtures/pilot-https';
import { AppModule } from '../src/app.module';
import { AccountsRepository } from '../src/auth/pilot/accounts.repository';
import {
  enforceAccountPaths,
  tokenHash,
} from '../src/auth/pilot/browser-policy';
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
const contextHeader = 'X-Learning-Hub-Session';
const mismatchHeader = 'X-Learning-Hub-Session-Mismatch';
const previousSink = process.env.PILOT_CONFIRMATION_SINK;
const fixture = randomUUID();
const identity = `pilot-test-${fixture}`;

function cookie(response: request.Response, name: string): string {
  const cookies = response.headers['set-cookie'] as unknown as string[];
  const value = cookies.find((entry) => entry.startsWith(`${name}=`));
  expect(value).toMatch(/HttpOnly; Secure; SameSite=Lax/);
  expect(value).toContain('Path=/');
  return value!.split(';')[0]!;
}

function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

run('CILogon pilot with the restricted database login', () => {
  let app: INestApplication<App>;
  let owner: InstanceType<typeof Client>;
  let runtime: InstanceType<typeof Client>;
  let pauseExchange:
    | {
        code: string;
        reached: ReturnType<typeof latch>;
        resume: ReturnType<typeof latch>;
      }
    | undefined;
  const contexts = new Map<string, string>();
  const testContacts = new Map<string, string>();
  const api = () => request(app.getHttpServer());

  it('stores public bug reports without granting the pilot runtime report-read access', async () => {
    const title = `Pilot report ${fixture}`;
    await api()
      .post(`${prefix}/bug-reports`)
      .send({ title, description: 'Synthetic local pilot report' })
      .expect(201, { accepted: true });
    const stored = (await owner.query(
      'SELECT title FROM public.bug_reports WHERE title = $1',
      [title],
    )) as { rows: unknown[] };
    expect(stored.rows).toEqual([{ title }]);
    await expect(
      runtime.query('SELECT title FROM public.bug_reports'),
    ).rejects.toMatchObject({ code: '42501' });
    await api().get(`${prefix}/bug-reports`).expect(404);
    await owner.query('DELETE FROM public.bug_reports WHERE title = $1', [
      title,
    ]);
  });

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
    process.env.ENABLE_LEARNING_PREFERENCES = 'true';
    await owner.query('UPDATE public.pilot_policy SET enabled=true');
    await owner.query(
      "UPDATE public.catalog_snapshots SET status='RETIRED' WHERE status='ACTIVE'",
    );
    await runtime.connect();
    await owner.query(
      `
      INSERT INTO public.catalog_snapshots
        (id, schema_version, bucket_object_key, object_sha256, file_checksums, entity_counts, relationship_counts, status)
      VALUES ($1, 'test', $1, 'test', '{}', '{}', '{}', 'ACTIVE')
    `,
      [fixture],
    );
    await owner.query(
      "INSERT INTO public.training_materials (id, snapshot_id, title) VALUES ($1, $1, 'Pilot fixture')",
      [fixture],
    );
    process.env.PILOT_CONFIRMATION_SINK = 'memory';
    await boot();
  });

  async function boot() {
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
          const verified = requireUcsdIdentity(
            { iss: cilogonIssuer, sub },
            {
              sub,
              idp:
                code === 'other-idp'
                  ? 'http://google.com/accounts/o8/id'
                  : 'urn:mace:incommon:ucsd.edu',
              email:
                code === 'profile-a'
                  ? 'learner@example.test'
                  : testContacts.get(code),
            },
          );
          if (pauseExchange?.code === code) {
            pauseExchange.reached.release();
            return pauseExchange.resume.wait.then(() => verified);
          }
          return verified;
        },
      })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.use(enforceAccountPaths);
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
  }

  afterAll(async () => {
    if (previousSink === undefined) delete process.env.PILOT_CONFIRMATION_SINK;
    else process.env.PILOT_CONFIRMATION_SINK = previousSink;
    await app?.close();
    await owner?.end();
    await runtime?.end();
  });

  async function start(code: string, binding = '') {
    const response = await api()
      .get(`${prefix}/auth/cilogon/login`)
      .set('Cookie', binding)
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
    return finish(await start(code));
  }

  async function finish({ binding, url }: Awaited<ReturnType<typeof start>>) {
    const response = await api()
      .get(url)
      .set('Cookie', binding)
      .expect('Referrer-Policy', 'no-referrer')
      .expect('Location', '/my-learning')
      .expect(303);
    const sessionCookie = cookie(response, '__Host-session');
    const me = await api()
      .get(`${prefix}/me`)
      .set('Cookie', sessionCookie)
      .expect(200);
    contexts.set(
      sessionCookie,
      (me.body as { sessionContext: string }).sessionContext,
    );
    return sessionCookie;
  }

  it('checks the private HTTPS boundary, provider failures and safe logout retry', async () => {
    await app.listen(0, '127.0.0.1');
    const proxy = await pilotProxy(Number(new URL(await app.getUrl()).port));
    const { send } = proxy;
    try {
      const login = '/auth/cilogon/login';
      const back = '/auth/cilogon/callback';
      expect((await send(login, {}, 'POST')).status).toBe(404);
      expect((await send('/me')).status).toBe(401);
      const count = async () =>
        (await owner.query(
          'SELECT (SELECT count(*) FROM users) AS users,(SELECT count(*) FROM learner_profiles) AS profiles,(SELECT count(*) FROM auth_sessions) AS sessions',
        )) as { rows: unknown[] };
      const before = (await count()).rows;
      async function attempt(code: string) {
        const start = await send(login, { 'sec-fetch-site': 'same-origin' });
        expect(start.status).toBe(303);
        const state = new URL(start.headers.location!).searchParams.get(
          'state',
        )!;
        const binding = start.headers['set-cookie']![0]!.split(';')[0]!;
        const url = back + '?state=' + state + '&code=' + code;
        const response = await send(url, { Cookie: binding });
        expect(response.headers['cache-control']).toBe('private, no-store');
        expect(response.headers['referrer-policy']).toBe('no-referrer');
        expect(response.body).not.toContain(state);
        expect(response.body).not.toContain('internal test provider detail');
        return { response, url, binding };
      }
      expect((await attempt('other-idp')).response.headers.location).toBe(
        '/account?status=denied',
      );
      expect((await attempt('outage')).response.headers.location).toBe(
        '/account?status=unavailable',
      );
      expect((await send('/health')).status).toBe(200);
      expect((await count()).rows).toEqual(before);
      const { response, url, binding } = await attempt('tls-pilot');
      expect(response.headers.location).toBe('/my-learning');
      const token = response.headers['set-cookie']![0]!;
      expect(token).toMatch(/__Host-session=.*HttpOnly; Secure; SameSite=Lax/);
      const Cookie = token.split(';')[0]!;
      expect((await send(url, { Cookie: binding })).headers.location).toBe(
        '/account?status=denied',
      );
      const me = await send('/me', { Cookie });
      expect(me.status).toBe(200);
      const headers = {
        Cookie,
        Origin: origin,
        [contextHeader]: (JSON.parse(me.body) as { sessionContext: string })
          .sessionContext,
      };
      const logout = () => send('/auth/logout', headers, 'POST');
      proxy.failLogout();
      expect((await logout()).status).toBe(503);
      expect((await send('/me', { Cookie })).status).toBe(200);
      expect((await logout()).status).toBe(204);
      expect((await send('/me', { Cookie })).status).toBe(401);
      expect(proxy.audit.join(' ')).not.toMatch(
        /\?|__Host-|tls-pilot|code=|state=/,
      );
    } finally {
      await proxy.close();
    }
  });

  it('refuses old attempts and sessions after withdrawal and reopening', async () => {
    const session = await signIn('withdrawn');
    const pending = await start('withdrawn');
    try {
      await owner.query('UPDATE public.pilot_policy SET enabled=false');
      await app.close();
      await boot();
      await api()
        .get(prefix + '/me')
        .set('Cookie', session)
        .expect(401);
      await api()
        .get(prefix + '/auth/cilogon/login')
        .expect(303)
        .expect('Location', '/account?status=unavailable');
    } finally {
      await owner.query('UPDATE public.pilot_policy SET enabled=true');
    }
    await api()
      .get(prefix + '/me')
      .set('Cookie', session)
      .expect(401);
    await api()
      .get(pending.url)
      .set('Cookie', pending.binding)
      .expect(303)
      .expect('Location', '/account?status=denied');
    await app.close();
    await boot();
    await api()
      .get(prefix + '/me')
      .set('Cookie', session)
      .expect(401);
    await signIn('withdrawn');
  });

  it('rejects a policy rotation after the guard read but before the private write', async () => {
    const session = await signIn('epoch-before-commit');
    const path = prefix + '/me/profile';
    const before = await api()
      .get(path)
      .set('Cookie', session)
      .set(contextHeader, contexts.get(session)!)
      .expect(200);
    const initial = before.body as {
      revision: number;
      displayName: string | null;
    };
    const repo = app.get(AccountsRepository);
    const original = repo.findSession.bind(repo);
    const hook = jest
      .spyOn(repo, 'findSession')
      .mockImplementationOnce(async (hash) => {
        const admitted = await original(hash);
        await owner.query('UPDATE public.pilot_policy SET enabled=false');
        await owner.query('UPDATE public.pilot_policy SET enabled=true');
        return admitted;
      });
    try {
      await api()
        .patch(path)
        .set('Origin', origin)
        .set('Cookie', session)
        .set(contextHeader, contexts.get(session)!)
        .send({
          revision: initial.revision,
          displayName: 'Must Not Commit',
        })
        .expect(401);
    } finally {
      hook.mockRestore();
      await owner.query(
        'UPDATE public.pilot_policy SET enabled=true WHERE NOT enabled',
      );
    }
    const fresh = await signIn('epoch-before-commit');
    const after = await api()
      .get(path)
      .set('Cookie', fresh)
      .set(contextHeader, contexts.get(fresh)!)
      .expect(200);
    expect(after.body).toMatchObject({ displayName: initial.displayName });
  });

  it('stores only the current learner profile and keeps CILogon email read-only', async () => {
    const a = await signIn('profile-a');
    const b = await signIn('profile-b');
    const path = `${prefix}/me/profile`;
    const get = (sessionCookie: string) =>
      api()
        .get(path)
        .set('Cookie', sessionCookie)
        .set(contextHeader, contexts.get(sessionCookie)!);
    const patch = (sessionCookie: string) =>
      api()
        .patch(path)
        .set('Origin', origin)
        .set('Cookie', sessionCookie)
        .set(contextHeader, contexts.get(sessionCookie)!);

    await api().get(path).expect(401);
    const first = await get(a)
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(first.body).toMatchObject({
      email: 'learner@example.test',
      displayName: null,
      setupComplete: false,
      revision: 0,
    });
    await api()
      .get(prefix + '/me/bookmarks')
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .expect(403);
    await patch(a)
      .set('Origin', 'https://elsewhere.test')
      .send({ displayName: 'Alex', revision: 0 })
      .expect(403);
    for (const invalid of [
      { email: 'not@example.test' },
      { userId: 'another' },
      { displayName: '  ' },
      { displayName: null },
      { topics: ['x'] },
      { inactivityDeadline: null },
    ]) {
      await patch(a)
        .send({ displayName: 'Alex', revision: 0, ...invalid })
        .expect(400);
    }
    const result = await patch(a)
      .send({
        displayName: '  My name  ',
        additionalEmail: 'other@example.test',
        revision: 0,
      })
      .expect(200);
    expect(result.body).toMatchObject({
      displayName: 'My name',
      setupComplete: true,
      revision: 1,
      additionalVerified: false,
    });
    await patch(a).send({ revision: 0, displayName: 'Stale' }).expect(409);
    await patch(a)
      .send({
        revision: 1,
        displayName: 'Wrong',
        preferences: { topics: ['bad'] },
        vocabularyVersion: 'pilot-1',
      })
      .expect(400);
    await patch(a)
      .send({
        revision: 1,
        preferences: { topics: ['containers'] },
        vocabularyVersion: 'pilot-1',
      })
      .expect(200);
    const issue = () =>
      api()
        .post(path + '/verification')
        .set('Cookie', a)
        .set('Origin', origin)
        .set(contextHeader, contexts.get(a)!)
        .send({ addressVersion: 1 });
    await issue().expect(202);
    await issue().expect(429);
    const inbox = app.get<ConfirmationInbox>(CONFIRMATION_SINK);
    const link = new URL(inbox.take('other@example.test')!);
    expect(link.origin + link.pathname).toBe(origin + '/account');
    expect(link.search).toBe('');
    const params = new URLSearchParams(link.hash.slice(1));
    expect(params.get('version')).toBe('1');
    const proof = params.get('confirm');
    const confirm = (cookie: string) =>
      api()
        .post(path + '/verification/confirm')
        .set('Cookie', cookie)
        .set('Origin', origin)
        .set(contextHeader, contexts.get(cookie)!)
        .send({ addressVersion: 1, proof });
    await confirm(b).expect(409);
    await confirm(a).expect(204);
    await confirm(a).expect(400);
    const again = await signIn('profile-a');
    expect((await get(again).expect(200)).body).toMatchObject({
      displayName: 'My name',
      preferences: { topics: ['containers'] },
      additionalVerified: true,
      setupComplete: true,
    });
    expect((await get(b).expect(200)).body).toMatchObject({
      displayName: null,
      email: null,
      setupComplete: false,
    });
  });

  // Only installed by the owner of the disposable pilot fixture. Force a real
  // statement failure after the write, including any preceding work in its tx.
  async function failWrite(
    event: string,
    table: string,
    attempt: () => Promise<unknown>,
  ) {
    await owner.query(`CREATE FUNCTION public.pilot_write_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture write fault'; END $$`);
    try {
      await owner.query(`CREATE TRIGGER pilot_write_fault AFTER ${event} ON public.${table}
        FOR EACH ROW EXECUTE FUNCTION public.pilot_write_fault()`);
      await attempt();
    } finally {
      await owner.query('DROP FUNCTION public.pilot_write_fault() CASCADE');
    }
  }

  it('keeps same-contact identities distinct and rolls back failed creation or renewal', async () => {
    const a = 'same-contact-a',
      b = 'same-contact-b';
    const inventory = async () =>
      (
        (await owner.query(
          `SELECT (SELECT count(*) FROM users) AS users,
        (SELECT count(*) FROM auth_identities) AS identities,
        (SELECT count(*) FROM auth_sessions) AS sessions,
        (SELECT count(*) FROM learner_profiles) AS profiles,
        (SELECT array_agg(cycle_generation ORDER BY user_id) FROM learner_profiles) AS generations`,
        )) as { rows: unknown[] }
      ).rows;
    const failed = async (subject: string, event: string) => {
      const before = await inventory();
      const attempt = await start(subject);
      await failWrite(event, 'learner_profiles', async () =>
        api()
          .get(attempt.url)
          .set('Cookie', attempt.binding)
          .expect(303)
          .expect('Location', '/account?status=unavailable'),
      );
      expect(await inventory()).toEqual(before);
    };
    testContacts.set(a, 'same@example.test');
    testContacts.set(b, 'same@example.test');
    try {
      await signIn(a);
      await failed(b, 'INSERT');
      await signIn(b);
      await failed(a, 'UPDATE');
      await signIn(a);
      const linked = await owner.query(
        `SELECT count(DISTINCT p.user_id)::int AS owners, count(DISTINCT i.subject)::int AS subjects,
                count(DISTINCT p.email)::int AS emails
         FROM learner_profiles p JOIN auth_identities i ON p.user_id=i.user_id
         WHERE i.subject=ANY($1::text[])`,
        [[identity + '/' + a, identity + '/' + b]],
      );
      expect(linked).toMatchObject({
        rows: [{ owners: 2, subjects: 2, emails: 1 }],
      });
    } finally {
      testContacts.delete(a);
      testContacts.delete(b);
    }
  });

  async function agingLearner(code: string) {
    const contact = code + '@example.test';
    testContacts.set(code, contact);
    const key = await signIn(code);
    const route = prefix + '/me';
    const auth = (r: request.Test, cookie = key) =>
      r
        .set('Origin', origin)
        .set('Cookie', cookie)
        .set(contextHeader, contexts.get(cookie)!);
    const me = await auth(api().get(route)).expect(200);
    const { id } = me.body as { id: string };
    const info = () => auth(api().get(route + '/profile'));
    await auth(api().patch(route + '/profile'))
      .send({ revision: 0, displayName: 'Alex' })
      .expect(200);
    await owner.query(
      'UPDATE learner_profiles SET cycle_start=NULL,cycle_generation=NULL WHERE user_id=$1',
      [id],
    );
    expect((await info().expect(200)).body).toMatchObject({
      inactivityDeadline: null,
    });
    const generation = randomUUID();
    const began = new Date('2024-02-29T12:00:00Z');
    await owner.query(
      "UPDATE learner_profiles SET cycle_start=$1,cycle_generation=$2,additional_email='extra@example.test',verified_at=now() WHERE user_id=$3",
      [began, generation, id],
    );
    const paths = route + '/learning-paths';
    const created = await auth(api().post(paths))
      .send({
        operationId: randomUUID(),
        collectionRevision: 0,
        title: 'Keep this path',
        items: [{ position: 0, materialId: fixture, source: 'library' }],
      })
      .expect(201);
    expect((await info().expect(200)).body).toMatchObject({
      inactivityDeadline: deadline(began).toISOString(),
    });
    const url = paths + '/' + (created.body as { id: string }).id;
    return {
      code,
      id,
      generation,
      began,
      info,
      path: (cookie = key) => auth(api().get(url), cookie),
    };
  }

  it('keeps the renewed learner and rolls back interrupted disposal before invalidating the old session', async () => {
    const pool = new Pool({
      host: '127.0.0.1',
      port: Number(process.env.DB_PORT),
      database: 'cilogon_pilot_test',
      user: 'postgres',
      password: 'local_pilot_owner',
    });
    const worker = await pool.connect();
    const send = jest.fn(() => Promise.resolve('dispatched' as const));
    const ports: Ports = {
      controls: () =>
        Promise.resolve({
          dispatch: true,
          disposal: true,
          hold: false,
          available: true,
          originals: [],
        }),
      reserve: () => Promise.resolve(true),
      confirm: () => Promise.resolve(),
      key: Buffer.alloc(32, 1),
      transport: { lookup: () => Promise.resolve('absent'), send },
    };
    const runCycle = (generation: string, date: Date) =>
      evaluateCycle(worker, generation, ports, () => date);
    try {
      const a = await agingLearner('renew-user');
      const b = await agingLearner('remove-user');
      const due = deadline(a.began);
      let returning = '';
      for (const [i, date] of reminders(a.began).entries()) {
        if (i === 2) {
          returning = await signIn(a.code);
          const renewed = (await owner.query(
            'SELECT cycle_start,cycle_generation FROM learner_profiles WHERE user_id=$1',
            [a.id],
          )) as { rows: { cycle_start: Date; cycle_generation: string }[] };
          const current = renewed.rows[0]!;
          expect(current.cycle_generation).not.toEqual(a.generation);
          expect((await a.info().expect(200)).body).toMatchObject({
            inactivityDeadline: deadline(current.cycle_start).toISOString(),
          });
        }
        expect((await runCycle(a.generation, date)).attempted).toBe(
          i < 2 ? 2 : 0,
        );
        expect((await runCycle(b.generation, date)).attempted).toBe(2);
      }
      expect(send).toHaveBeenCalledTimes(12);
      expect((await runCycle(a.generation, due)).disposed).toBe(0);
      await failWrite('DELETE', 'users', () =>
        expect(runCycle(b.generation, due)).rejects.toThrow('reconciliation'),
      );
      await b.path().expect(200);
      expect((await runCycle(b.generation, due)).disposed).toBe(1);
      expect((await runCycle(b.generation, due)).disposed).toBe(0);
      await b.path().expect(401);
      await b.info().expect(401);
      await a.path(returning).expect(200);
      expect(
        await owner.query(
          'SELECT user_id FROM bookmarks WHERE user_id=ANY($1::uuid[])',
          [[a.id, b.id]],
        ),
      ).toMatchObject({ rows: [{ user_id: a.id }] });
    } finally {
      worker.release();
      await pool.end();
    }
  });

  it('resumes across new sessions after every setup boundary and updates only the verified contact', async () => {
    const subject = 'returning-owner';
    const path = prefix + '/me/profile';
    const auth = (r: request.Test, key: string) =>
      r
        .set('Origin', origin)
        .set('Cookie', key)
        .set(contextHeader, contexts.get(key)!);
    const returning = async () => {
      const key = await signIn(subject);
      const read = await auth(api().get(path), key).expect(200);
      const me = await auth(api().get(prefix + '/me'), key).expect(200);
      return {
        key,
        id: (me.body as { id: string }).id,
        profile: read.body as { revision: number; setupComplete: boolean },
      };
    };
    const first = await returning();
    expect(first.profile.setupComplete).toBe(false);
    const retry = await returning();
    expect(retry.profile.setupComplete).toBe(false);
    await auth(api().patch(path), retry.key)
      .send({ revision: 0, displayName: 'Alex Lee' })
      .expect(200);
    const saved = {};
    for (const [group, id] of Object.entries({
      topics: 'python',
      experience: 'new',
      goals: 'speed',
      resources: 'expanse',
      formats: 'paths',
    })) {
      const current = await returning();
      expect(current.id).toBe(first.id);
      expect(current.profile).toMatchObject({
        setupComplete: true,
        displayName: 'Alex Lee',
        preferences: saved,
      });
      const preferences = { [group]: [id] };
      await auth(api().patch(path), current.key)
        .send({
          revision: current.profile.revision,
          preferences,
          vocabularyVersion: 'pilot-1',
        })
        .expect(200);
      Object.assign(saved, preferences);
    }
    for (const address of ['before@example.test', 'now@example.test', null]) {
      if (address) testContacts.set(subject, address);
      else testContacts.delete(subject);
      const current = await returning();
      expect(current.id).toBe(first.id);
      expect(current.profile).toMatchObject({
        email: address,
        setupComplete: true,
        preferences: saved,
      });
    }
    await owner.query(
      "UPDATE learner_profiles SET display_name='A-B',preferences=$1 WHERE user_id=$2",
      [
        {
          ...saved,
          topics: ['python', 'former'],
          experience: ['few', 'expert'],
        },
        first.id,
      ],
    );
    const legacy = await returning();
    expect(legacy.profile).toMatchObject({
      previousName: 'A-B',
      displayName: null,
      setupComplete: false,
      preferences: { topics: ['python'], experience: [] },
      previousChoices: expect.arrayContaining([
        { group: 'topics', values: ['python', 'former'] },
      ]) as unknown,
    });
    await auth(api().get(prefix + '/me/bookmarks'), legacy.key).expect(403);
    const repaired = await auth(api().patch(path), legacy.key)
      .send({ revision: legacy.profile.revision, displayName: 'Alex' })
      .expect(200);
    expect(repaired.body).toMatchObject({
      setupComplete: true,
      preferences: { topics: ['python'] },
    });
    expect(
      await owner.query(
        'SELECT preferences FROM learner_profiles WHERE user_id=$1',
        [first.id],
      ),
    ).toMatchObject({
      rows: [
        {
          preferences: {
            topics: ['python', 'former'],
            experience: ['few', 'expert'],
          },
        },
      ],
    });
  });

  it('isolates all preference groups, fails combined edits atomically and preserves hidden answers', async () => {
    const a = await signIn('prefs-owner');
    const b = await signIn('prefs-other');
    const path = prefix + '/me/profile';
    const get = (key: string) =>
      api().get(path).set('Cookie', key).set(contextHeader, contexts.get(key)!);
    const patch = (key: string) =>
      api()
        .patch(path)
        .set('Cookie', key)
        .set('Origin', origin)
        .set(contextHeader, contexts.get(key)!);
    const choices = {
      topics: ['linux'],
      experience: ['few'],
      goals: ['scale'],
      resources: ['cloud'],
      formats: ['tutorials'],
    };
    const vocabularyVersion = 'pilot-1';
    for (const key of [a, b])
      await patch(key)
        .send({ revision: 0, displayName: 'Learner' })
        .expect(200);
    await patch(a)
      .send({ revision: 1, vocabularyVersion, preferences: choices })
      .expect(200);
    await api().get(path).expect(401);
    const publicRows = await api()
      .get(prefix + '/materials')
      .expect(200);
    expect(publicRows.text).not.toMatch(
      /"preferences"|"previousChoices"|"additionalEmail"|"displayName"/,
    );
    const original = {
      displayName: 'Learner',
      additionalEmail: null,
      revision: 2,
      preferences: choices,
    };
    const combined = {
      displayName: 'Changed',
      additionalEmail: 'another@example.test',
      revision: 2,
      vocabularyVersion,
    };
    for (const preferences of [
      { topics: ['python'], resources: ['none', 'cloud'] },
      { experience: ['new', 'few'] },
      { formats: ['paths', 'paths'] },
      { roles: ['maintainer'] },
      { goals: ['unknown'] },
    ]) {
      await patch(a)
        .send({ ...combined, preferences })
        .expect(400);
    }
    await patch(a)
      .send({
        ...combined,
        vocabularyVersion: 'not-supported',
        preferences: choices,
      })
      .expect(409);
    await patch(a)
      .send({
        ...combined,
        additionalEmail: 'invalid',
        preferences: { topics: [] },
      })
      .expect(400);
    await failWrite('UPDATE OF preferences', 'learner_profiles', async () =>
      patch(a)
        .send({ ...combined, preferences: { topics: ['python'] } })
        .expect(500),
    );
    expect((await get(a).expect(200)).body).toMatchObject(original);
    expect((await get(b).expect(200)).body).toMatchObject({
      revision: 1,
      preferences: { topics: [] },
    });
    await get(b).set(contextHeader, contexts.get(a)!).expect(409);
    await api().get(path).expect(401);
    process.env.ENABLE_LEARNING_PREFERENCES = 'false';
    try {
      const hidden = await get(a).expect(200);
      expect(hidden.body).toMatchObject({ preferencesAvailable: false });
      expect((hidden.body as { preferences: unknown }).preferences).toEqual({});
      await patch(a)
        .send({ ...combined, preferences: { topics: [] } })
        .expect(409);
    } finally {
      process.env.ENABLE_LEARNING_PREFERENCES = 'true';
    }
    const again = await signIn('prefs-owner');
    expect((await get(again).expect(200)).body).toMatchObject(original);
    await patch(again)
      .send({
        revision: 2,
        vocabularyVersion,
        preferences: { experience: ['expert'], resources: ['none'] },
      })
      .expect(200);
    expect((await get(again).expect(200)).body).toMatchObject({
      revision: 3,
      preferences: { ...choices, experience: ['expert'], resources: ['none'] },
    });
    const empty = {
      topics: [],
      experience: [],
      goals: [],
      resources: [],
      formats: [],
    };
    await patch(again)
      .send({ revision: 3, vocabularyVersion, preferences: empty })
      .expect(200);
    expect(
      (await get(await signIn('prefs-owner')).expect(200)).body,
    ).toMatchObject({ revision: 4, preferences: empty });
  });

  it('invalidates a pending link on replacement and keeps the account-wide send limit', async () => {
    const session = await signIn('change-contact');
    const path = prefix + '/me/profile';
    const auth = (req: request.Test) =>
      req
        .set('Cookie', session)
        .set('Origin', origin)
        .set(contextHeader, contexts.get(session)!);
    const inbox = app.get<ConfirmationInbox>(CONFIRMATION_SINK);
    await auth(api().patch(path))
      .send({
        revision: 0,
        displayName: 'Learner',
        additionalEmail: 'first@example.test',
      })
      .expect(200);
    const issue = (addressVersion: number) =>
      auth(api().post(path + '/verification')).send({ addressVersion });
    await issue(1).expect(202);
    const first = new URL(inbox.take('first@example.test')!);
    const proof = new URLSearchParams(first.hash.slice(1)).get('confirm');
    await auth(api().patch(path))
      .send({ revision: 1, additionalEmail: 'second@example.test' })
      .expect(200);
    await issue(1).expect(409);
    await issue(2).expect(429);
    expect(inbox.take('second@example.test')).toBeUndefined();
    const confirm = (addressVersion: number) =>
      auth(api().post(path + '/verification/confirm')).send({
        addressVersion,
        proof,
      });
    await confirm(1).expect(409);
    await confirm(2).expect(400);
    expect((await auth(api().get(path)).expect(200)).body).toMatchObject({
      additionalEmail: 'second@example.test',
      additionalVerified: false,
      revision: 2,
    });
  });

  it('commits final library picks once, not on reorder, and rejects stale and foreign changes', async () => {
    const a = await signIn('path-a'),
      b = await signIn('path-b');
    const route = prefix + '/me';
    const auth = (r: request.Test, c = a) =>
      r
        .set('Origin', origin)
        .set('Cookie', c)
        .set(contextHeader, contexts.get(c)!);
    for (const c of [a, b])
      await auth(api().patch(route + '/profile'), c)
        .send({ displayName: 'Alex', revision: 0 })
        .expect(200);
    const paths = route + '/learning-paths',
      target = route + '/collections/material/' + fixture;
    const draft = {
      operationId: randomUUID(),
      collectionRevision: 0,
      title: 'First job',
      goal: 'Use Slurm',
      items: [{ position: 0, materialId: fixture, source: 'library' }],
    };
    await auth(api().post(paths))
      .send({ ...draft, items: [] })
      .expect(400);
    await auth(api().post(paths))
      .send({
        ...draft,
        items: [
          ...draft.items,
          { materialId: 'absent', position: 1, source: 'library' },
        ],
      })
      .expect(400);
    await auth(api().get(route + '/bookmarks')).expect(200, []);
    for (const [event, table] of [
      ['INSERT', 'bookmarks'],
      ['INSERT', 'personal_learning_paths'],
      ['INSERT', 'personal_path_items'],
      ['UPDATE OF collection_revision', 'learner_profiles'],
      ['INSERT', 'path_operations'],
    ] as const) {
      await failWrite(event, table, async () =>
        auth(api().post(paths)).send(draft).expect(500),
      );
      await auth(api().get(paths)).expect(200, []);
      await auth(api().get(route + '/bookmarks')).expect(200, []);
      const receipts = await owner.query(
        'SELECT operation_id FROM public.path_operations WHERE operation_id=$1',
        [draft.operationId],
      );
      expect(receipts).toMatchObject({ rows: [] });
    }
    const created = await auth(api().post(paths)).send(draft).expect(201);
    const { id } = created.body as { id: string };
    expect(
      (await auth(api().post(paths)).send(draft).expect(201)).body,
    ).toMatchObject({ id, goal: draft.goal, revision: 1 });
    await auth(api().post(paths))
      .send({ ...draft, title: 'Other' })
      .expect(409);
    const query = { kind: 'material', view: 'saved', page: 1 };
    const list = () =>
      auth(api().post(route + '/collections/query')).send(query);
    expect((await list().expect(200)).body).toMatchObject({
      revision: 1,
      total: 1,
      items: [{ id: fixture, saved: true }],
    });
    await auth(api().put(target))
      .send({ saved: false, revision: 1 })
      .expect(200);
    await auth(api().put(target))
      .send({ saved: false, revision: 1 })
      .expect(200);
    await auth(api().put(target))
      .send({ saved: true, revision: 1 })
      .expect(409);
    const path = paths + '/' + id;
    const duplicate = await auth(api().post(paths), b)
      .send({ ...draft, operationId: randomUUID() })
      .expect(201);
    const otherPath = paths + '/' + (duplicate.body as { id: string }).id;
    expect(otherPath).not.toBe(path);
    await auth(api().get(path), b).expect(404);
    await auth(api().get(otherPath)).expect(404);
    await auth(api().patch(path), b)
      .send({
        ...draft,
        operationId: randomUUID(),
        revision: 1,
        collectionRevision: 1,
      })
      .expect(404);
    await auth(api().delete(path), b).send({ revision: 1 }).expect(404);
    const change = {
      ...draft,
      title: 'Edited',
      operationId: randomUUID(),
      revision: 1,
      collectionRevision: 2,
    };
    await auth(api().patch(path)).send(change).expect(200);
    await auth(api().patch(path))
      .send({ ...change, operationId: randomUUID(), collectionRevision: 3 })
      .expect(409);
    expect((await list().expect(200)).body).toMatchObject({ total: 0 });
    await auth(api().delete(path)).send({ revision: 1 }).expect(409);
    await auth(api().delete(path)).send({ revision: 2 }).expect(204);
    await auth(api().get(path)).expect(404);
    expect(
      (await auth(api().get(otherPath), b).expect(200)).body,
    ).toMatchObject({
      title: draft.title,
      revision: 1,
      items: [{ materialId: fixture, position: 0 }],
    });
    expect(
      (
        await auth(api().post(route + '/collections/query'), b)
          .send(query)
          .expect(200)
      ).body,
    ).toMatchObject({ total: 1, items: [{ id: fixture, saved: true }] });
  });

  it('serializes path saves with unstar and catalog retirement, without reviving retired or removed bookmarks', async () => {
    const sessionCookie = await signIn('path-race');
    const route = prefix + '/me';
    const paths = route + '/learning-paths';
    const auth = (r: request.Test) =>
      r
        .set('Cookie', sessionCookie)
        .set('Origin', origin)
        .set(contextHeader, contexts.get(sessionCookie)!);
    await auth(api().patch(route + '/profile'))
      .send({ displayName: 'Taylor', revision: 0 })
      .expect(200);
    const target = route + '/collections/material/' + fixture;
    await auth(api().put(target))
      .send({ saved: true, revision: 0 })
      .expect(200);
    const draft = {
      title: 'Training',
      operationId: randomUUID(),
      collectionRevision: 1,
      items: [{ materialId: fixture, position: 0, source: 'bookmarks' }],
    };
    const [create, unstar] = await Promise.all([
      auth(api().post(paths)).send(draft),
      auth(api().put(target)).send({ saved: false, revision: 1 }),
    ]);
    expect([
      [201, 409],
      [409, 200],
    ]).toContainEqual([create.status, unstar.status]);
    // Even if the removal won, exercise the existing-path branch below.
    const created =
      create.status === 201
        ? create
        : await auth(api().post(paths))
            .send({
              ...draft,
              operationId: randomUUID(),
              collectionRevision: 2,
              items: [{ materialId: fixture, position: 0, source: 'library' }],
            })
            .expect(201);
    const prior = unstar.status === 409 ? 2 : 3;
    await auth(api().put(target))
      .send({ saved: false, revision: prior })
      .expect(200);
    const revision = prior + 1;
    await auth(api().get(route + '/bookmarks')).expect(200, []);
    const next = {
      ...draft,
      operationId: randomUUID(),
      collectionRevision: revision,
      items: [{ materialId: fixture, position: 0, source: 'library' }],
    };
    const before = await auth(api().get(paths)).expect(200);
    await owner.query('BEGIN');
    let released = false;
    try {
      await owner.query('SELECT pg_advisory_xact_lock(713318392101)');
      const pending = auth(api().post(paths))
        .send(next)
        .then((response) => response.status);
      let waiting = false;
      for (let n = 0; n < 100 && !waiting; n++) {
        const locks = (await owner.query(
          'SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid)) AND datname=current_database()',
        )) as { rows: unknown[] };
        waiting = locks.rows.length > 0;
        if (!waiting) await setTimeout(15);
      }
      await owner.query(
        "UPDATE catalog_snapshots SET status='RETIRED' WHERE id=$1",
        [fixture],
      );
      await owner.query('COMMIT');
      released = true;
      expect(await pending).toBe(400);
      expect(waiting).toBe(true);
      await auth(api().get(route + '/bookmarks')).expect(200, []);
      const list = await auth(api().get(paths)).expect(200);
      expect(list.body).toHaveLength((before.body as unknown[]).length);
      const id = (created.body as { id: string }).id;
      const existing = paths + '/' + id;
      const edited = await auth(api().patch(existing))
        .send({
          operationId: randomUUID(),
          collectionRevision: revision,
          revision: 1,
          title: 'New title',
        })
        .expect(200);
      expect((edited.body as { items: unknown[] }).items).toEqual([
        { materialId: fixture, position: 0 },
      ]);
      await auth(api().get(route + '/bookmarks')).expect(200, []);
    } finally {
      if (!released) await owner.query('ROLLBACK');
      await owner.query(
        "UPDATE catalog_snapshots SET status='ACTIVE' WHERE id=$1",
        [fixture],
      );
    }
  });

  async function session(sessionCookie: string) {
    const result = (await owner.query(
      `
      SELECT id, browser_binding_hash, last_seen_at, idle_expires_at, expires_at, revoked_at
      FROM public.auth_sessions
      WHERE token_hash = $1
    `,
      [tokenHash(sessionCookie.split('=')[1]!)],
    )) as {
      rows: {
        id: string;
        browser_binding_hash: string;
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

  it('rejects path aliases before login, callback, learner, and logout handlers', async () => {
    for (const path of [
      `${prefix}/auth/CILogon/login`,
      `${prefix}/auth/cilogon/login/`,
    ]) {
      const alias = await api()
        .get(path)
        .expect(404)
        .expect('Cache-Control', 'private, no-store');
      expect(alias.headers['set-cookie']).toBeUndefined();
    }
    const attempt = await start('exact-route');
    for (const path of [
      attempt.url.replace('/callback?', '/Callback?'),
      attempt.url.replace('/callback?', '/callback/?'),
    ]) {
      const alias = await api()
        .get(path)
        .set('Cookie', attempt.binding)
        .expect(404);
      expect(alias.headers['set-cookie']).toBeUndefined();
    }
    const signedIn = await finish(attempt);
    const before = await session(signedIn);
    for (const path of [
      `${prefix}/Me/bookmarks`,
      `${prefix}/me/bookmarks/`,
      `${prefix}/me/Learning-Paths`,
      `${prefix}/me/learning-paths/${fixture}/`,
    ]) {
      await api()
        .get(path)
        .set('Cookie', signedIn)
        .set(contextHeader, contexts.get(signedIn)!)
        .set(activity, '1')
        .expect(404)
        .expect('Cache-Control', 'private, no-store');
    }
    for (const path of [`${prefix}/auth/Logout`, `${prefix}/auth/logout/`]) {
      const alias = await api()
        .post(path)
        .set('Cookie', signedIn)
        .set('Origin', origin)
        .set(contextHeader, contexts.get(signedIn)!)
        .expect(404);
      expect(alias.headers['set-cookie']).toBeUndefined();
    }
    expect(await session(signedIn)).toEqual(before);
  });

  it('rejects stale or absent context without reading, writing, touching, clearing, or cancelling', async () => {
    const browser = await start('stale-context');
    const stale = await finish(browser);
    const live = await finish(await start('current-context', browser.binding));
    const pending = await start('still-pending', browser.binding);
    expect(pending.binding).toBe(browser.binding);
    const before = await session(live);
    const oldContext = contexts.get(stale)!;
    const me = await api()
      .get(`${prefix}/me`)
      .set('Cookie', live)
      .set(contextHeader, oldContext)
      .expect(200);
    const current = (me.body as { sessionContext: string }).sessionContext;
    expect(current).toBe(before.id);
    expect(before.browser_binding_hash).toBe(
      tokenHash(browser.binding.split('=')[1]!),
    );
    expect(current).not.toBe(oldContext);
    await api()
      .get(`${prefix}/me/bookmarks`)
      .set('Cookie', live)
      .set(activity, '1')
      .expect('Cache-Control', 'private, no-store')
      .expect(mismatchHeader, '1')
      .expect(409);
    await api()
      .get(`${prefix}/me/learning-paths`)
      .set('Cookie', live)
      .set(contextHeader, oldContext)
      .expect('Cache-Control', 'private, no-store')
      .expect(mismatchHeader, '1')
      .expect(409);
    await api()
      .post(`${prefix}/me/bookmarks`)
      .set('Cookie', live)
      .set('Origin', origin)
      .set(contextHeader, oldContext)
      .send({ materialId: fixture })
      .expect(mismatchHeader, '1')
      .expect(409);
    await api()
      .get(`${prefix}/me/bookmarks`)
      .set('Cookie', live)
      .set(contextHeader, current)
      .expect(403);
    for (const context of ['', oldContext]) {
      const logout = await api()
        .post(`${prefix}/auth/logout`)
        .set('Cookie', `${live}; ${browser.binding}`)
        .set('Origin', origin)
        .set(contextHeader, context)
        .expect('Cache-Control', 'private, no-store')
        .expect(mismatchHeader, '1')
        .expect(409);
      expect(logout.headers['set-cookie']).toBeUndefined();
    }
    expect(await session(live)).toEqual(before);
    await finish(pending);
  });

  it('logout cancels consumed and pending attempts during a paused provider exchange, including replay', async () => {
    const browser = await start('before-cancellation');
    const signedIn = await finish(browser);
    const pending = await start('pending-cancellation', browser.binding);
    const racing = await start('paused-exchange', browser.binding);
    const reached = latch();
    const resume = latch();
    pauseExchange = { code: 'paused-exchange', reached, resume };
    const response = api()
      .get(racing.url)
      .set('Cookie', racing.binding)
      .then((result) => result);
    try {
      await Promise.race([
        reached.wait,
        response.then(() => {
          throw new Error('Exchange did not pause');
        }),
      ]);
      const replay = await api()
        .get(racing.url)
        .set('Cookie', racing.binding)
        .expect('Location', '/account?status=denied')
        .expect(303);
      expect(replay.headers['set-cookie']).toBeUndefined();
      await api()
        .post(`${prefix}/auth/logout`)
        .set('Origin', origin)
        .set('Cookie', `${signedIn}; ${racing.binding}`)
        .set(contextHeader, contexts.get(signedIn)!)
        .expect(204);
    } finally {
      resume.release();
      pauseExchange = undefined;
    }
    const denied = await response;
    expect(denied.get('Location')).toBe('/account?status=denied');
    expect(denied.headers['set-cookie']).toBeUndefined();
    for (const attempt of [pending, racing]) {
      await api()
        .get(attempt.url)
        .set('Cookie', attempt.binding)
        .expect('Location', '/account?status=denied')
        .expect(303);
    }
    await api().get(`${prefix}/me`).set('Cookie', signedIn).expect(401);
    const created = (await owner.query(
      'SELECT user_id FROM public.auth_identities WHERE subject = $1',
      [`${identity}/paused-exchange`],
    )) as { rows: unknown[] };
    expect(created.rows).toEqual([]);
  });

  it('logout without a session cookie revokes a finalized callback whose response has not arrived', async () => {
    const racing = await start('pause-after-commit');
    const repository = app.get(AccountsRepository);
    const finalize = repository.establishSession.bind(repository);
    const reached = latch();
    const resume = latch();
    const spy = jest
      .spyOn(repository, 'establishSession')
      .mockImplementationOnce(async (...args) => {
        const result = await finalize(...args);
        reached.release();
        await resume.wait;
        return result;
      });
    const response = api()
      .get(racing.url)
      .set('Cookie', racing.binding)
      .then((result) => result);
    try {
      await Promise.race([
        reached.wait,
        response.then(() => {
          throw new Error('Finalization did not pause');
        }),
      ]);
      const logout = await api()
        .post(`${prefix}/auth/logout`)
        .set('Cookie', racing.binding)
        .set('Origin', origin)
        .expect(204);
      expect(logout.headers['set-cookie']).toBeUndefined();
    } finally {
      resume.release();
      spy.mockRestore();
    }
    const delayed = await response;
    expect(delayed.get('Location')).toBe('/my-learning');
    const revoked = cookie(delayed, '__Host-session');
    expect((await session(revoked)).revoked_at).not.toBeNull();
    await api().get(`${prefix}/me`).set('Cookie', revoked).expect(401);
    await api()
      .get(racing.url)
      .set('Cookie', racing.binding)
      .expect('Location', '/account?status=denied')
      .expect(303);
  });

  it('binds state to the initiating browser and denies replay, ineligible identity, and outages safely', async () => {
    await api().head(`${prefix}/auth/cilogon/login`).expect(404);
    const attempt = await start('other-idp');
    await api()
      .get(attempt.url)
      .expect('Location', '/account?status=denied')
      .expect(303);
    const denied = await api()
      .get(attempt.url)
      .set('Cookie', attempt.binding)
      .expect('Location', '/account?status=denied')
      .expect(303);
    expect(denied.text).not.toContain('other-idp');
    expect(denied.headers['set-cookie']).toBeUndefined();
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
      'SELECT user_id FROM public.auth_identities WHERE subject = ANY($1::text[])',
      [[`${identity}/other-idp`, `${identity}/outage`]],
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
    for (const cookie of [a, b])
      await api()
        .patch(prefix + '/me/profile')
        .set('Origin', origin)
        .set('Cookie', cookie)
        .set(contextHeader, contexts.get(cookie)!)
        .send({ displayName: 'Alex', revision: 0 })
        .expect(200);
    const me = await api()
      .get(`${prefix}/me`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .expect(200);
    const account = me.body as {
      id: string;
      username: string;
      sessionContext: string;
    };
    expect(typeof account.id).toBe('string');
    expect(typeof account.username).toBe('string');
    expect(account).toEqual({
      id: account.id,
      username: account.username,
      email: null,
      role: 'LEARNER',
      sessionContext: contexts.get(a),
    });
    const first = await session(a);
    expect(
      first.expires_at.getTime() - first.last_seen_at.getTime(),
    ).toBeLessThanOrEqual(86_400_000);
    expect(first.idle_expires_at.getTime() - first.last_seen_at.getTime()).toBe(
      7_200_000,
    );
    await api()
      .get(`${prefix}/me`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .set(activity, '1')
      .expect(200);
    await api()
      .get(`${prefix}/health`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .set(activity, '1')
      .expect(200);
    await api()
      .get(`${prefix}/me/bookmarks`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .expect(200, []);
    await api()
      .post(`${prefix}/me/bookmarks`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .set('Origin', 'https://other.example.test')
      .send({ materialId: fixture })
      .expect(403);
    await api()
      .post(`${prefix}/me/bookmarks`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .set('Origin', origin)
      .send({ materialId: fixture, userId: fixture })
      .expect(400);
    expect(await session(a)).toEqual(first);
    await api()
      .get(`${prefix}/me/bookmarks`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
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
      .set(contextHeader, contexts.get(a)!)
      .set('Origin', origin)
      .send({ materialId: fixture, revision: 0 })
      .expect(201);
    expect((await session(a)).last_seen_at.getTime()).toBeGreaterThan(
      foreground.last_seen_at.getTime(),
    );
    const duplicate = await api()
      .post(`${prefix}/me/bookmarks`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .set('Origin', origin)
      .send({ materialId: fixture })
      .expect('Cache-Control', 'private, no-store')
      .expect(409);
    expect(duplicate.get(mismatchHeader)).toBeUndefined();
    await api()
      .get(`${prefix}/me/bookmarks`)
      .set('Cookie', b)
      .set(contextHeader, contexts.get(b)!)
      .set(activity, '1')
      .expect(200, []);
    await api()
      .delete(`${prefix}/me/bookmarks/${fixture}`)
      .set('Cookie', b)
      .set(contextHeader, contexts.get(b)!)
      .set('Origin', origin)
      .send({ revision: 0 })
      .expect(204);
    const bookmarks = await api()
      .get(`${prefix}/me/bookmarks`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .expect(200);
    expect(bookmarks.body).toEqual([
      expect.objectContaining({ materialId: fixture }),
    ]);
    const libraryOnly = `${fixture}-library`;
    await owner.query(
      "INSERT INTO public.training_materials (id, snapshot_id, title) VALUES ($1, $2, 'Library fixture')",
      [libraryOnly, fixture],
    );
    const created = await api()
      .post(`${prefix}/me/learning-paths`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .set('Origin', origin)
      .send({
        title: 'Pilot',
        operationId: randomUUID(),
        collectionRevision: 1,
        items: [{ materialId: libraryOnly, position: 0, source: 'library' }],
      })
      .expect(201);
    const path = `${prefix}/me/learning-paths/${(created.body as { id: string }).id}`;
    const before = await session(b);
    await api()
      .get(path)
      .set('Cookie', b)
      .set(contextHeader, contexts.get(b)!)
      .set(activity, '1')
      .expect(404);
    await api()
      .patch(path)
      .set('Cookie', b)
      .set(contextHeader, contexts.get(b)!)
      .set('Origin', origin)
      .send({
        title: 'Hijack',
        operationId: randomUUID(),
        revision: 1,
        collectionRevision: 0,
      })
      .expect(404);
    await api()
      .delete(path)
      .send({ revision: 1 })
      .set('Cookie', b)
      .set(contextHeader, contexts.get(b)!)
      .set('Origin', origin)
      .expect(404);
    expect(await session(b)).toEqual(before);
    await api()
      .patch(path)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .set('Origin', origin)
      .send({
        title: 'Updated',
        operationId: randomUUID(),
        revision: 1,
        collectionRevision: 2,
      })
      .expect(200);
    await api()
      .patch(path)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .set('Origin', origin)
      .send({
        operationId: randomUUID(),
        revision: 2,
        collectionRevision: 3,
        items: [
          { materialId: 'not-in-catalog', position: 0, source: 'library' },
        ],
      })
      .expect(400);
    await api()
      .get(path)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .set(activity, '1')
      .expect(200);
    await api()
      .post(`${prefix}/auth/logout`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .expect(403);
    await api()
      .post(`${prefix}/auth/logout`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .set('Origin', origin)
      .expect(204);
    await api()
      .get(`${prefix}/me`)
      .set('Cookie', a)
      .set(contextHeader, contexts.get(a)!)
      .expect(401);
    await api()
      .get(`${prefix}/me`)
      .set('Cookie', b)
      .set(contextHeader, contexts.get(b)!)
      .expect(200);
    const repeat = await signIn('alice');
    await api()
      .get(`${prefix}/me`)
      .set('Cookie', repeat)
      .expect(200, { ...account, sessionContext: contexts.get(repeat) });
    expect(contexts.get(repeat)).not.toBe(contexts.get(a));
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
    const account = a.body as { id: string };
    await api()
      .get(`${prefix}/me`)
      .set('Cookie', second)
      .expect(200, { ...account, sessionContext: contexts.get(second) });
    expect(contexts.get(second)).not.toBe(contexts.get(first));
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
    const attempt = await start('operator-target');
    const denied = await api()
      .get(attempt.url)
      .set('Cookie', attempt.binding)
      .expect('Location', '/account?status=denied')
      .expect(303);
    expect(denied.headers['set-cookie']).toBeUndefined();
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

  it.each([
    [
      'GRANT TEMPORARY ON DATABASE cilogon_pilot_test TO PUBLIC',
      'REVOKE TEMPORARY ON DATABASE cilogon_pilot_test FROM PUBLIC',
    ],
    [
      'GRANT CREATE ON DATABASE cilogon_pilot_test TO cilogon_pilot_runtime',
      'REVOKE CREATE ON DATABASE cilogon_pilot_test FROM cilogon_pilot_runtime',
    ],
    [
      'GRANT UPDATE (nonce) ON public.oidc_login_transactions TO PUBLIC',
      'REVOKE UPDATE (nonce) ON public.oidc_login_transactions FROM PUBLIC',
    ],
    [
      'GRANT SELECT ON public.account_role_audit TO cilogon_pilot_runtime',
      'REVOKE SELECT ON public.account_role_audit FROM cilogon_pilot_runtime',
    ],
    [
      'GRANT SELECT (role) ON public.users TO cilogon_pilot_runtime WITH GRANT OPTION',
      'REVOKE GRANT OPTION FOR SELECT (role) ON public.users FROM cilogon_pilot_runtime',
    ],
    [
      "ALTER TABLE public.users ALTER COLUMN role SET DEFAULT 'ADMIN'",
      "ALTER TABLE public.users ALTER COLUMN role SET DEFAULT 'LEARNER'",
    ],
  ])(
    'rejects unauthorized database settings at startup: %s',
    async (setup, restore) => {
      const repository = app.get(AccountsRepository);
      await owner.query(setup);
      try {
        await expect(repository.onModuleInit()).rejects.toThrow(
          'restricted runtime grants',
        );
      } finally {
        await owner.query(restore);
      }
      await expect(repository.onModuleInit()).resolves.toBeUndefined();
    },
  );

  // Replay only the answers from the local browser, never a caller-provided user or URL.
  function persistedCheckpoints() {
    const states = new Map<
      number,
      { id: string; key: string; next: number; revision: number }
    >();
    return async (width: number, body: object) => {
      const subject = 'restart-' + String(width);
      const { index, preferences } = body as {
        index: number;
        preferences: unknown;
      };
      const path = prefix + '/me/profile';
      const withSession = (r: request.Test, key: string) =>
        r
          .set('Origin', origin)
          .set('Cookie', key)
          .set(contextHeader, contexts.get(key)!);
      const lookup = async (key: string) => {
        const me = await withSession(api().get(prefix + '/me'), key).expect(
          200,
        );
        return (me.body as { id: string }).id;
      };
      if (index === 0) {
        expect(states.has(width)).toBe(false);
        testContacts.set(subject, 'test@example.test');
        const key = await signIn(subject);
        const id = await lookup(key);
        for (const previous of states.values())
          expect(id).not.toBe(previous.id);
        await owner.query(
          "UPDATE learner_profiles SET display_name='Legacy-Name',preferences=$1 WHERE user_id=$2",
          [{ topics: ['legacy-topic'] }, id],
        );
        states.set(width, { id, key, next: 0, revision: 0 });
      }
      const current = states.get(width)!;
      expect(index).toBe(current.next);
      if (index > 0) {
        const change =
          index === 1
            ? { displayName: 'Taylor Kim' }
            : { preferences, vocabularyVersion: 'pilot-1' };
        await withSession(api().patch(path), current.key)
          .send({ revision: current.revision, ...change })
          .expect(200);
      }
      if (index === 5) testContacts.set(subject, 'new@example.test');
      if (index === 6) testContacts.delete(subject);
      const renewed = await signIn(subject);
      expect(await lookup(renewed)).toBe(current.id);
      const reply = await withSession(api().get(path), renewed).expect(200);
      const profile = reply.body as {
        revision: number;
        previousChoices?: unknown[];
      };
      if (index < 2)
        expect(profile.previousChoices).toEqual([
          { group: 'topics', values: ['legacy-topic'] },
        ]);
      states.set(width, {
        id: current.id,
        key: renewed,
        next: index + 1,
        revision: profile.revision,
      });
      return { status: reply.status, body: profile };
    };
  }

  it.each(['material', 'publicPath'])(
    'keeps newest %s first across sub-millisecond saves and clock rollback',
    async (kind) => {
      const cookie = await signIn('order-' + kind);
      const auth = (r: request.Test) =>
        r
          .set('Origin', origin)
          .set('Cookie', cookie)
          .set(contextHeader, contexts.get(cookie)!);
      const route = prefix + '/me';
      await auth(api().patch(route + '/profile'))
        .send({ displayName: 'Alex', revision: 0 })
        .expect(200);
      const { id } = (await auth(api().get(route)).expect(200)).body as {
        id: string;
      };
      const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
      const material = kind === 'material';
      if (material)
        await owner.query(
          'INSERT INTO training_materials(id,snapshot_id,title) SELECT t,$1,t FROM unnest($2::text[]) t',
          [fixture, ids],
        );
      else
        await owner.query(
          'INSERT INTO curated_learning_paths(id,title,is_published) SELECT t,t::text,true FROM unnest($1::uuid[]) t',
          [ids],
        );
      const save = (target: string, revision: number) =>
        auth(api().put(route + '/collections/' + kind + '/' + target))
          .send({ saved: true, revision })
          .expect(200);
      const saved = async () => {
        const result = await auth(api().post(route + '/collections/query'))
          .send({ kind, view: 'saved', page: 1 })
          .expect(200);
        return (result.body as { items: { id: string }[] }).items.map(
          (item) => item.id,
        );
      };
      await save(ids[0]!, 0);
      await save(ids[1]!, 1);
      const [table, key] = material
        ? ['bookmarks', 'material_id']
        : ['public_path_saves', 'path_id'];
      // Two distinct database times that both round down to the same JS Date.
      await owner.query(
        `UPDATE ${table} SET created_at = date_trunc('second', now()) + interval '1 day'
         + CASE WHEN ${key} = $2 THEN interval '1 microsecond' ELSE interval '0' END
         WHERE user_id = $1`,
        [id, ids[1]],
      );
      expect(await saved()).toEqual([ids[1], ids[0]]);
      await save(ids[2]!, 2);
      expect(await saved()).toEqual([ids[2], ids[1], ids[0]]);
      await save(ids[0]!, 0);
      expect(await saved()).toEqual([ids[2], ids[1], ids[0]]);
      if (material) {
        await auth(api().post(route + '/learning-paths'))
          .send({
            operationId: randomUUID(),
            collectionRevision: 3,
            title: 'Mixed sources',
            items: [
              { position: 0, materialId: ids[0], source: 'bookmarks' },
              { position: 1, materialId: fixture, source: 'library' },
            ],
          })
          .expect(201);
        expect(await saved()).toEqual([fixture, ids[2], ids[1], ids[0]]);
      }
    },
  );

  const catalogSnapshot = process.env.PILOT_CATALOG_TEST;
  if (catalogSnapshot) {
    it(
      'walks an entire validated candidate with owner-specific bookmarks, search, counts and public path saves',
      async () => {
        expect(catalogSnapshot).toMatch(
          /^snapshot-v3-\d{8}T\d{6}Z-[a-f0-9]{12}$/,
        );
        const all = (await owner.query(
          'SELECT id,title FROM training_materials WHERE snapshot_id=$1',
          [catalogSnapshot],
        )) as { rows: { id: string; title: string }[] };
        const ordered = all.rows
          .sort(
            (a, b) =>
              a.title.localeCompare(b.title, 'en') ||
              a.id.localeCompare(b.id, 'en'),
          )
          .map((v) => v.id);
        expect(ordered.length).toBeGreaterThan(11);
        const staged = await owner.query(
          'SELECT status FROM catalog_snapshots WHERE id=$1',
          [catalogSnapshot],
        );
        expect(staged).toMatchObject({ rows: [{ status: 'VALIDATED' }] });
        const a = await signIn('candidate-owner');
        const b = await signIn('candidate-other');
        const route = prefix + '/me';
        const auth = (r: request.Test, c = a) =>
          r
            .set('Cookie', c)
            .set(contextHeader, contexts.get(c)!)
            .set('Origin', origin);
        for (const c of [a, b])
          await auth(api().patch(route + '/profile'), c)
            .send({ revision: 0, displayName: 'Alex' })
            .expect(200);
        const list = async (input: Record<string, unknown>, c = a) =>
          (
            await auth(api().post(route + '/collections/query'), c)
              .send({ kind: 'material', view: 'discover', page: 1, ...input })
              .expect(200)
          ).body as {
            total: number;
            items: { id: string; saved: boolean }[];
            range: number[];
            page: number;
            revision: number;
          };
        const put = (kind: string, id: string, revision: number, c = a) =>
          auth(api().put(route + '/collections/' + kind + '/' + id), c)
            .send({ revision, saved: true })
            .expect(200);
        const paths = Array.from({ length: 11 }, () => randomUUID());
        try {
          const code = 'during-catalog-refresh';
          const reached = latch(),
            resume = latch();
          pauseExchange = { code, reached, resume };
          const login = signIn(code);
          try {
            await Promise.race([
              reached.wait,
              login.then(() => {
                throw new Error('Exchange did not pause');
              }),
            ]);
            await owner.query('BEGIN');
            try {
              await owner.query(
                "UPDATE catalog_snapshots SET status='RETIRED' WHERE id=$1",
                [fixture],
              );
              await owner.query(
                "UPDATE catalog_snapshots SET status='ACTIVE' WHERE id=$1",
                [catalogSnapshot],
              );
              await owner.query('COMMIT');
            } catch (error) {
              await owner.query('ROLLBACK');
              throw error;
            }
          } finally {
            resume.release();
            pauseExchange = undefined;
          }
          const first = await login;
          const resumed = await signIn(code);
          const account = async (key: string) => {
            const res = await auth(api().get(route), key).expect(200);
            return (res.body as { id: string }).id;
          };
          expect(await account(first)).toBe(await account(resumed));
          expect(
            await owner.query(
              'SELECT i.user_id FROM auth_identities i JOIN learner_profiles p ON i.user_id=p.user_id WHERE i.subject=$1',
              [identity + '/' + code],
            ),
          ).toMatchObject({ rows: [{ user_id: await account(first) }] });
          await owner.query(
            "INSERT INTO curated_learning_paths (id,title,is_published) SELECT id,'Pilot '||id::text,true FROM unnest($1::uuid[]) id",
            [paths],
          );
          const browserRoot = process.env.PILOT_COLLECTION_BROWSER;
          if (browserRoot) {
            const phone = await signIn('phone-reader'),
              desktop = await signIn('desktop-reader');
            for (const key of [phone, desktop])
              await auth(api().patch(route + '/profile'), key)
                .send({ revision: 0, displayName: 'Casey' })
                .expect(200);
            const checkpoint = persistedCheckpoints();
            await exerciseBrowser(
              browserRoot,
              async (width, method, endpoint, body) => {
                if (method === 'CHECKPOINT') return checkpoint(width, body);
                const url = prefix + endpoint;
                const response = await auth(
                  method === 'PUT' ? api().put(url) : api().post(url),
                  width === 390 ? phone : desktop,
                ).send(body);
                return {
                  status: response.status,
                  body: response.body as unknown,
                };
              },
            );
          }
          let revision = 0;
          for (const [kind, ids] of [
            ['material', ordered.slice(0, 11)],
            ['publicPath', paths],
          ] as const) {
            for (let count = 0; count <= 11; count++) {
              if (count) await put(kind, ids[count - 1]!, revision++);
              const first = await list({ kind, view: 'saved' });
              expect(first.total).toBe(count);
              expect(first.items.map((v) => v.id)).toEqual(
                ids.slice(0, count).reverse().slice(0, 6),
              );
              if (count > 6)
                expect(
                  (await list({ kind, view: 'saved', page: 2 })).items.map(
                    (v) => v.id,
                  ),
                ).toEqual(ids.slice(0, count - 6).reverse());
            }
            expect((await list({ kind, view: 'saved' }, b)).total).toBe(0);
          }
          await put('publicPath', paths[0]!, 0, b);
          expect(
            (await list({ kind: 'publicPath', view: 'saved' }, b)).total,
          ).toBe(1);
          expect(
            (await list({ kind: 'publicPath', view: 'saved' })).total,
          ).toBe(11);
          for (const includeSaved of [true, false]) {
            const expected = includeSaved ? ordered : ordered.slice(11);
            const seen: string[] = [];
            for (let page = 1; seen.length < expected.length; page++) {
              const result = await list({
                page,
                revision,
                includeSaved,
                snapshot: catalogSnapshot,
              });
              expect(result.total).toBe(expected.length);
              expect(result.range).toEqual([
                seen.length + 1,
                Math.min(seen.length + 6, expected.length),
              ]);
              expect(result.items.length).toBeGreaterThan(0);
              seen.push(...result.items.map((v) => v.id));
            }
            expect(seen).toEqual(expected);
          }
          const terms = await list({ terms: 'pYThON hpC', includeSaved: true });
          expect(terms.total).toBeGreaterThan(0);
          expect(
            await list({ terms: 'HPC Python', includeSaved: true }),
          ).toEqual(terms);
          expect((await list({ terms: 'nomatchesinthiscatalog' })).total).toBe(
            0,
          );
          const last = await list({ page: 99999 });
          await put('material', last.items.at(-1)!.id, revision++);
          const after = await list({ page: last.page, revision });
          expect(after.page).toBe(Math.ceil((last.total - 1) / 6));
          expect(after.total).toBe(last.total - 1);
        } finally {
          await owner.query(
            "UPDATE catalog_snapshots SET status='VALIDATED' WHERE id=$1",
            [catalogSnapshot],
          );
          await owner.query(
            "UPDATE catalog_snapshots SET status='ACTIVE' WHERE id=$1",
            [fixture],
          );
          await owner.query(
            'UPDATE curated_learning_paths SET is_published=false WHERE id=ANY($1::uuid[])',
            [paths],
          );
        }
      },
      process.env.PILOT_COLLECTION_BROWSER ? 360000 : 120000,
    );
  }
});
