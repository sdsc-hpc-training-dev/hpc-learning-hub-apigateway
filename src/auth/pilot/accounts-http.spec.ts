/* eslint-disable max-lines-per-function -- Keep each route's security cases together. */
import { type ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { lastValueFrom, of, throwError } from 'rxjs';
import { UserRole } from '../../database/entities/user.entity';
import { AccountsController } from './accounts.controller';
import type { AccountsRepository } from './accounts.repository';
import {
  BrowserPolicy,
  enforceAccountPaths,
  tokenHash,
} from './browser-policy';
import type { CilogonClientService } from './cilogon.service';
import { LearnerActivityInterceptor } from './learner-activity.interceptor';
import {
  type PilotRequest,
  PilotSessionGuard,
  SessionMode,
} from './pilot-session.guard';

const origin = 'https://pilot.example.test';
const path = '/api/v1/auth/cilogon/callback';
const state = 's'.repeat(43);
const binding = 'b'.repeat(43);
const token = 't'.repeat(43);
const user = {
  id: 'user',
  username: 'learner',
  email: null,
  role: UserRole.LEARNER,
  sessionContext: 'a67fc9e9-4061-412c-8e8a-2255d2417303',
};

function fixture({
  method = 'GET',
  headers = {},
  url = `${path}?state=${state}&code=test`,
  mode,
}: {
  method?: string;
  headers?: Record<string, string>;
  url?: string;
  mode?: 'passive' | 'logout';
} = {}) {
  const request = {
    method,
    originalUrl: url,
    path: url.split('?')[0],
    headers,
    get: (header: string) => headers[header.toLowerCase()],
  } as unknown as PilotRequest;
  const response = {
    set: jest.fn(),
    redirect: jest.fn(),
    cookie: jest.fn(),
    clearCookie: jest.fn(),
    sendStatus: jest.fn(),
  };
  const handler = () => undefined;
  if (mode) Reflect.defineMetadata(SessionMode.KEY, mode, handler);
  const context = {
    getHandler: () => handler,
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ExecutionContext;
  return { request, response, res: response as unknown as Response, context };
}

function setup() {
  const store = {
    startAttempt: jest.fn(),
    consumeAttempt: jest
      .fn()
      .mockResolvedValue({ nonce: 'nonce', pkceVerifier: 'verifier' }),
    establishSession: jest.fn().mockResolvedValue(new Date()),
    findSession: jest
      .fn()
      .mockResolvedValue({ ...user, browserBindingHash: tokenHash(binding) }),
    cancelBrowserLogin: jest.fn(),
    touchSession: jest.fn(),
  };
  const oidc = {
    buildLoginUrl: jest
      .fn()
      .mockResolvedValue(new URL('https://cilogon.org/authorize')),
    exchangeCode: jest.fn().mockResolvedValue({
      issuer: 'https://cilogon.org',
      subject: 'verified',
    }),
  };
  const accounts = store as unknown as AccountsRepository;
  const browser = new BrowserPolicy();
  return {
    store,
    oidc,
    browser,
    controller: new AccountsController(
      accounts,
      browser,
      oidc as unknown as CilogonClientService,
    ),
    guard: new PilotSessionGuard(accounts, browser, new Reflector()),
    interceptor: new LearnerActivityInterceptor(accounts),
  };
}

const savedEnv = process.env;
beforeEach(() => {
  process.env = {
    ...savedEnv,
    NODE_ENV: 'production',
    CILOGON_REDIRECT_URI: origin + path,
    CILOGON_CLIENT_ID: 'fake',
    CILOGON_CLIENT_SECRET: 'fake',
  };
});
afterEach(() => {
  process.env = savedEnv;
});

describe('pilot browser policy', () => {
  it.each([
    ['/api/v1/auth/cilogon/Callback?code=private', false, true],
    ['/API/v1/me', false, true],
    ['/api/v1/me/bookmarks/', false, true],
    ['/api/v1/me/bookmarks/CaseSensitiveMaterial', false, true],
    ['/api/v1/auth/cilogon/callback?code=private', true, true],
    ['/api/v1/materials/', true, false],
  ])('only routes canonical account paths: %s', (url, allowed, accountPath) => {
    const http = fixture({ url });
    const next = jest.fn();
    enforceAccountPaths(http.request, http.res, next);
    expect(next).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(http.response.sendStatus).toHaveBeenCalledTimes(allowed ? 0 : 1);
    expect(http.response.set).toHaveBeenCalledTimes(accountPath ? 2 : 0);
  });

  it.each([
    undefined,
    '',
    'not a URL',
    `http://localhost${path}`,
    `${origin}${path}?`,
    `${origin}${path}#anchor`,
    `${origin}${path}/`,
    `https://user:password@pilot.example.test${path}`,
  ])('rejects noncanonical production callback %p', (uri) => {
    if (uri === undefined) delete process.env.CILOGON_REDIRECT_URI;
    else process.env.CILOGON_REDIRECT_URI = uri;
    expect(() => new BrowserPolicy().onModuleInit()).toThrow('same-origin');
  });

  it('allows HTTP loopback in local dev, but still requires server credentials', () => {
    process.env.NODE_ENV = 'development';
    process.env.CILOGON_REDIRECT_URI = `http://127.0.0.1:3000${path}`;
    const browser = new BrowserPolicy();
    expect(() => browser.onModuleInit()).not.toThrow();
    delete process.env.CILOGON_CLIENT_SECRET;
    expect(() => browser.onModuleInit()).toThrow('client configuration');
    process.env.CILOGON_REDIRECT_URI = `http://elsewhere.example.test${path}`;
    expect(() => browser.callbackUrl()).toThrow('same-origin');
  });
});

describe('pilot login and callback', () => {
  it('rejects cross-site or HEAD login without creating a transaction', async () => {
    const { controller, store } = setup();
    const cross = fixture({ headers: { 'sec-fetch-site': 'same-site' } });
    await controller.login(cross.request, cross.res);
    expect(cross.response.redirect).toHaveBeenCalledWith(
      303,
      '/account?status=denied',
    );
    const head = fixture({ method: 'HEAD' });
    await expect(
      controller.login(head.request, head.res),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      controller.callback(head.request, head.res),
    ).rejects.toMatchObject({ status: 404 });
    expect(store.startAttempt).not.toHaveBeenCalled();
  });

  it('registers the cancellable login before calling the provider', async () => {
    const { controller, oidc, store } = setup();
    const http = fixture({
      headers: { cookie: `__Host-oidc-login=${binding}` },
    });
    await controller.login(http.request, http.res);
    expect(store.startAttempt).toHaveBeenCalledWith(
      expect.any(String),
      tokenHash(binding),
      expect.any(Object),
    );
    expect(store.startAttempt.mock.invocationCallOrder[0]).toBeLessThan(
      oidc.buildLoginUrl.mock.invocationCallOrder[0]!,
    );
  });

  it('bounds login work and fails closed during provider outage', async () => {
    const { controller, oidc, store } = setup();
    const http = fixture();
    oidc.buildLoginUrl.mockRejectedValueOnce(new Error('private error'));
    await controller.login(http.request, http.res);
    expect(http.response.redirect).toHaveBeenLastCalledWith(
      303,
      '/account?status=unavailable',
    );
    for (let count = 1; count < 121; count++) {
      await controller.login(http.request, http.res);
    }
    expect(http.response.redirect).toHaveBeenLastCalledWith(
      303,
      '/account?status=unavailable',
    );
    expect(store.startAttempt).toHaveBeenCalledTimes(120);
    expect(http.response.cookie).toHaveBeenCalledTimes(119);
  });

  it.each([
    path,
    `${path}?${'x'.repeat(4096)}`,
    `${path}?code=x`,
    `${path}?state=${state}&state=${state}&code=x`,
    `${path}?state=short&code=x`,
  ])('rejects malformed callback before consuming state', async (url) => {
    const { controller, store } = setup();
    const http = fixture({
      url,
      headers: { cookie: `__Host-oidc-login=${binding}` },
    });
    await controller.callback(http.request, http.res);
    expect(http.response.redirect).toHaveBeenCalledWith(
      303,
      '/account?status=denied',
    );
    expect(store.consumeAttempt).not.toHaveBeenCalled();
  });

  it.each([
    ['', '__Host-oidc-login=bad'],
    [
      'error=access_denied&error_description=sensitive',
      `__Host-oidc-login=${binding}`,
    ],
    ['code=a&code=b', `__Host-oidc-login=${binding}`],
    ['code=bad%20code', `__Host-oidc-login=${binding}`],
    ['', `__Host-oidc-login=${binding}`],
  ])('does not exchange invalid callback input %p', async (query, cookie) => {
    const { controller, oidc, store } = setup();
    const http = fixture({
      url: `${path}?state=${state}&${query}`,
      headers: { cookie },
    });
    await controller.callback(http.request, http.res);
    expect(oidc.exchangeCode).not.toHaveBeenCalled();
    expect(store.establishSession).not.toHaveBeenCalled();
    expect(http.response.redirect).toHaveBeenCalledWith(
      303,
      '/account?status=denied',
    );
  });

  it('caps valid-looking callback traffic before hitting storage', async () => {
    const { controller, store } = setup();
    store.consumeAttempt.mockResolvedValue(undefined);
    const http = fixture({
      headers: { cookie: `__Host-oidc-login=${binding}` },
    });
    for (let count = 0; count < 241; count++) {
      await controller.callback(http.request, http.res);
    }
    expect(store.consumeAttempt).toHaveBeenCalledTimes(240);
    expect(http.response.redirect).toHaveBeenLastCalledWith(
      303,
      '/account?status=unavailable',
    );
  });

  it('consumes state and uses only the verified identity for account creation', async () => {
    const { controller, store, oidc } = setup();
    const http = fixture({
      headers: { cookie: `__Host-oidc-login=${binding}` },
    });
    await controller.callback(http.request, http.res);
    expect(store.consumeAttempt).toHaveBeenCalledWith(
      tokenHash(state),
      tokenHash(binding),
    );
    expect(oidc.exchangeCode).toHaveBeenCalledWith(
      new URL(origin + http.request.originalUrl),
      {
        state,
        nonce: 'nonce',
        pkceVerifier: 'verifier',
      },
    );
    expect(http.response.redirect).toHaveBeenCalledWith(303, '/my-learning');
    expect(http.response.clearCookie).not.toHaveBeenCalled();
  });
});

describe('pilot sessions and activity', () => {
  const cookie = `__Host-session=${token}`;
  it.each([undefined, '', '__Host-session=bad', `${cookie}; ${cookie}`])(
    'rejects missing, invalid, and duplicate session cookies: %p',
    async (header) => {
      const { guard, store } = setup();
      const http = fixture({
        headers: header === undefined ? {} : { cookie: header },
      });
      await expect(guard.canActivate(http.context)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(store.findSession).not.toHaveBeenCalled();
    },
  );

  it('returns only the guarded account and requires exact Origin for mutation and logout', async () => {
    const { controller, guard, store } = setup();
    const head = fixture({
      method: 'HEAD',
      headers: { cookie },
      mode: 'passive',
    });
    await expect(guard.canActivate(head.context)).resolves.toBe(true);
    expect(controller.me(head.request)).toEqual(user);
    const cross = fixture({
      method: 'POST',
      headers: { cookie, origin: origin + ':443' },
    });
    await expect(guard.canActivate(cross.context)).rejects.toMatchObject({
      status: 403,
    });
    const same = fixture({
      method: 'POST',
      mode: 'logout',
      headers: {
        cookie,
        origin,
        'x-learning-hub-session': user.sessionContext,
      },
    });
    await expect(guard.canActivate(same.context)).resolves.toBe(true);
    await controller.logout(same.request, same.res);
    expect(store.cancelBrowserLogin).toHaveBeenCalledWith(
      tokenHash(binding),
      null,
    );
    const noCookie = fixture({
      method: 'POST',
      headers: { origin },
      mode: 'logout',
    });
    await expect(guard.canActivate(noCookie.context)).resolves.toBe(true);
    await controller.logout(noCookie.request, noCookie.res);
    expect(store.cancelBrowserLogin).toHaveBeenLastCalledWith(undefined, null);
    expect(noCookie.response.clearCookie).not.toHaveBeenCalled();
    store.findSession.mockResolvedValue(undefined);
    await expect(guard.canActivate(head.context)).rejects.toMatchObject({
      status: 401,
    });
  });

  it.each([{}, { 'x-learning-hub-session': 'stale' }])(
    'rejects a missing or mismatched context before authorizing: %p',
    async (headers) => {
      const { guard } = setup();
      const http = fixture({ headers: { ...headers, cookie } });
      await expect(guard.canActivate(http.context)).rejects.toMatchObject({
        status: 409,
      });
      expect(http.request.currentUser).toBeUndefined();
    },
  );

  it.each([
    ['GET', '1', true, true],
    ['GET', '0', true, false],
    ['GET', '1', false, false],
    ['HEAD', '1', true, false],
    ['POST', '', true, true],
    ['PATCH', '', true, true],
  ])(
    'touches only successful eligible activity: %s %s %p',
    async (method, activity, session, touch) => {
      const { interceptor, store } = setup();
      const http = fixture({
        method,
        url: '/api/v1/me/bookmarks',
        headers: { 'x-learning-hub-activity': activity },
      });
      if (session)
        http.request.pilotSession = {
          user,
          tokenHash: 'hash',
          browserBindingHash: 'binding-hash',
        };
      await expect(
        lastValueFrom(
          interceptor.intercept(http.context, { handle: () => of('ok') }),
        ),
      ).resolves.toBe('ok');
      expect(store.touchSession).toHaveBeenCalledTimes(touch ? 1 : 0);
      const failure = throwError(() => new Error('handler failed'));
      await expect(
        lastValueFrom(
          interceptor.intercept(http.context, { handle: () => failure }),
        ),
      ).rejects.toThrow('handler failed');
      expect(store.touchSession).toHaveBeenCalledTimes(touch ? 1 : 0);
    },
  );
});
