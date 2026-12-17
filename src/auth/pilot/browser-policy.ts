import { ForbiddenException, Injectable, OnModuleInit } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { sessionCookieName } from '../session-cookie';

const callbackPath = '/api/v1/auth/cilogon/callback';
const accountPrefix =
  /^\/api\/v1\/(?:me(?:\/|$)|auth\/(?:cilogon|logout)(?:\/|$))/i;
const routes = new Map<string, string[]>([
  ['/api/v1/me', ['GET', 'HEAD']],
  ['/api/v1/me/profile', ['GET', 'PATCH']],
  ['/api/v1/me/profile/verification', ['POST']],
  ['/api/v1/me/profile/verification/confirm', ['POST']],
  ['/api/v1/me/collections/query', ['POST']],
  ['/api/v1/me/bookmarks', ['GET', 'POST']],
  ['/api/v1/me/learning-paths', ['GET', 'POST']],
  ['/api/v1/auth/cilogon/login', ['GET']],
  [callbackPath, ['GET']],
  ['/api/v1/auth/logout', ['POST']],
]);
const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const pathItem = new RegExp('^/api/v1/me/learning-paths/' + uuid + '$');
const publicItem = new RegExp(
  '^/api/v1/me/collections/publicPath/' + uuid + '$',
);
function allowedMethods(path: string): string[] {
  if (pathItem.test(path)) return ['GET', 'PATCH', 'DELETE'];
  if (
    publicItem.test(path) ||
    /^\/api\/v1\/me\/collections\/material\/[a-zA-Z0-9_-]{1,128}$/.test(path)
  )
    return ['PUT'];
  if (/^\/api\/v1\/me\/bookmarks\/[a-zA-Z0-9_-]{1,128}$/.test(path))
    return ['DELETE'];
  return routes.get(path) ?? [];
}
const opaqueToken = /^[A-Za-z0-9_-]{43}$/;
export const loginCookieName = () =>
  process.env.NODE_ENV === 'production' ? '__Host-oidc-login' : 'oidc-login';

@Injectable()
export class BrowserPolicy implements OnModuleInit {
  onModuleInit(): void {
    this.callbackUrl();
    if (
      !process.env.CILOGON_CLIENT_ID?.trim() ||
      !process.env.CILOGON_CLIENT_SECRET?.trim()
    ) {
      throw new Error('Accounts require CILogon client configuration');
    }
  }

  callbackUrl(): URL {
    // Never derive the public origin from Host or a forwarded header.
    try {
      const configured = process.env.CILOGON_REDIRECT_URI ?? '';
      const url = new URL(configured);
      const localHttp =
        process.env.NODE_ENV !== 'production' &&
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (
        (url.protocol === 'https:' || localHttp) &&
        configured === url.origin + callbackPath
      )
        return url;
    } catch {
      // Do not include the configured value in errors.
    }
    throw new Error(
      'Accounts require an exact same-origin CILOGON_REDIRECT_URI',
    );
  }

  assertMutationOrigin(request: Request): void {
    if (request.get('origin') !== this.callbackUrl().origin) {
      throw new ForbiddenException();
    }
  }
}

export function protectAccountResponse(response: Response): void {
  response.set('Cache-Control', 'private, no-store');
  response.set('Referrer-Policy', 'no-referrer');
}

export function enforceAccountPaths(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const path = request.path;
  if (accountPrefix.test(path)) {
    protectAccountResponse(response);
    if (!allowedMethods(path).includes(request.method)) {
      response.sendStatus(404);
      return;
    }
    if (
      ['POST', 'PATCH', 'PUT'].includes(request.method) &&
      path !== '/api/v1/auth/logout' &&
      !request.is('application/json')
    ) {
      response.sendStatus(415);
      return;
    }
  }
  next();
}

export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('base64url');
}

export function isOpaqueToken(
  value: string | null | undefined,
): value is string {
  return typeof value === 'string' && opaqueToken.test(value);
}

export function readTokenCookie(request: Request, name: string): string | null {
  const prefix = `${name}=`;
  const matches = (request.headers.cookie ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(prefix));
  const token = matches[0]?.slice(prefix.length);
  return matches.length === 1 && isOpaqueToken(token) ? token : null;
}

export function readSessionHash(request: Request): string | null {
  const token = readTokenCookie(request, sessionCookieName());
  return token ? tokenHash(token) : null;
}
