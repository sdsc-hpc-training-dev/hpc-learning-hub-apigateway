import {
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { UserResponseDto } from '../../users/dto/user-response.dto';
import {
  sessionCookieClearOptions,
  sessionCookieName,
  sessionCookieOptions,
} from '../session-cookie';
import { AccountsRepository } from './accounts.repository';
import {
  BrowserPolicy,
  isOpaqueToken,
  loginCookieName,
  protectAccountResponse,
  randomToken,
  readTokenCookie,
  tokenHash,
} from './browser-policy';
import { CilogonClientService } from './cilogon.service';
import {
  type PilotRequest,
  PilotSessionGuard,
  SessionMode,
} from './pilot-session.guard';

class RequestBudget {
  private remaining = 0;
  private resetAt = 0;

  constructor(private readonly perMinute: number) {}

  take(): boolean {
    if (Date.now() >= this.resetAt) {
      this.resetAt = Date.now() + 60_000;
      this.remaining = this.perMinute;
    }
    if (this.remaining === 0) return false;
    this.remaining--;
    return true;
  }
}

@Controller()
export class AccountsController {
  // Fixed-memory backstop per process; the public edge also needs client-based limits.
  private readonly loginBudget = new RequestBudget(120);
  private readonly callbackBudget = new RequestBudget(240);

  constructor(
    private readonly accounts: AccountsRepository,
    private readonly browser: BrowserPolicy,
    private readonly cilogon: CilogonClientService,
  ) {}

  @Get('auth/cilogon/login')
  async login(
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    protectAccountResponse(response);
    if (request.method !== 'GET') throw new NotFoundException();
    const fetchSite = request.get('Sec-Fetch-Site');
    if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) {
      response.redirect(303, '/account?status=denied');
      return;
    }
    if (!this.loginBudget.take()) {
      response.redirect(303, '/account?status=unavailable');
      return;
    }
    try {
      const state = randomToken();
      const nonce = randomToken();
      const pkceVerifier = randomToken();
      const browserBinding =
        readTokenCookie(request, loginCookieName()) ?? randomToken();
      await this.accounts.startAttempt(
        tokenHash(state),
        tokenHash(browserBinding),
        { nonce, pkceVerifier },
      );
      const url = await this.cilogon.buildLoginUrl({
        state,
        nonce,
        pkceVerifier,
      });
      response.cookie(loginCookieName(), browserBinding, {
        ...sessionCookieClearOptions(),
        // Keep cancellation possible until any session minted by this attempt expires.
        maxAge: 25 * 60 * 60 * 1000,
      });
      response.redirect(303, url.href);
    } catch {
      response.redirect(303, '/account?status=unavailable');
    }
  }

  @Get('auth/cilogon/callback')
  async callback(
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    protectAccountResponse(response);
    if (request.method !== 'GET') throw new NotFoundException();
    try {
      const callback = this.callbackUrl(request.originalUrl);
      const states = callback.searchParams.getAll('state');
      const state = states[0];
      const browserBinding = readTokenCookie(request, loginCookieName());
      if (states.length !== 1 || !isOpaqueToken(state) || !browserBinding) {
        throw new UnauthorizedException();
      }
      if (!this.callbackBudget.take()) {
        response.redirect(303, '/account?status=unavailable');
        return;
      }
      const stateHash = tokenHash(state);
      const browserBindingHash = tokenHash(browserBinding);
      const attempt = await this.accounts.consumeAttempt(
        stateHash,
        browserBindingHash,
      );
      if (!attempt) throw new UnauthorizedException();

      const codes = callback.searchParams.getAll('code');
      if (
        callback.searchParams.has('error') ||
        codes.length !== 1 ||
        !/^[\x21-\x7e]{1,2048}$/.test(codes[0] ?? '')
      ) {
        throw new UnauthorizedException();
      }
      const identity = await this.cilogon.exchangeCode(callback, {
        ...attempt,
        state,
      });
      const token = randomToken();
      const expiresAt = await this.accounts.establishSession(
        stateHash,
        browserBindingHash,
        identity,
        tokenHash(token),
      );
      if (!expiresAt) throw new UnauthorizedException();
      response.cookie(
        sessionCookieName(),
        token,
        sessionCookieOptions(expiresAt),
      );
      response.redirect(303, '/my-learning');
    } catch (error) {
      const status =
        error instanceof UnauthorizedException ? 'denied' : 'unavailable';
      response.redirect(303, `/account?status=${status}`);
    }
  }

  private callbackUrl(originalUrl: string): URL {
    const callback = this.browser.callbackUrl();
    const queryIndex = originalUrl.indexOf('?');
    if (queryIndex < 0 || originalUrl.length > 4096)
      throw new UnauthorizedException();
    callback.search = originalUrl.slice(queryIndex);
    return callback;
  }

  @Post('auth/logout')
  @UseGuards(PilotSessionGuard)
  @SessionMode('logout')
  @HttpCode(204)
  async logout(
    @Req() request: PilotRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const binding = readTokenCookie(request, loginCookieName());
    await this.accounts.cancelBrowserLogin(
      request.pilotSession?.browserBindingHash,
      binding ? tokenHash(binding) : null,
    );
    if (request.pilotSession) {
      response.clearCookie(sessionCookieName(), sessionCookieClearOptions());
    }
  }

  @Get('me')
  @UseGuards(PilotSessionGuard)
  @SessionMode('passive')
  me(
    @Req() request: PilotRequest,
  ): UserResponseDto & { sessionContext: string } {
    return request.pilotSession!.user;
  }
}
