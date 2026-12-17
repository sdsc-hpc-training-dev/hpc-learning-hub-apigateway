import { Injectable, UnauthorizedException } from '@nestjs/common';
import { isEmail } from 'class-validator';
import type * as oidc from 'openid-client';
import { ucsdIdp } from './institution-policy';
import { BrowserPolicy } from './browser-policy';

export const cilogonIssuer = 'https://cilogon.org';

interface LoginParameters {
  state: string;
  nonce: string;
  pkceVerifier: string;
}

export interface PilotIdentity {
  issuer: typeof cilogonIssuer;
  subject: string;
  institution: typeof ucsdIdp;
  email?: string;
}

function expired(exp: unknown) {
  return (
    exp !== undefined &&
    (typeof exp !== 'number' ||
      !Number.isFinite(exp) ||
      exp <= Date.now() / 1000)
  );
}
export function requireUcsdIdentity(
  claims: { iss?: unknown; sub?: unknown; exp?: unknown; idp?: unknown },
  profile: {
    iss?: unknown;
    sub?: unknown;
    idp?: unknown;
    email?: unknown;
  },
): PilotIdentity {
  if (
    claims.iss !== cilogonIssuer ||
    typeof claims.sub !== 'string' ||
    !/^[\x21-\x7e]{1,255}$/.test(claims.sub) ||
    profile.sub !== claims.sub ||
    (profile.iss !== undefined && profile.iss !== claims.iss) ||
    expired(claims.exp) ||
    (claims.idp !== undefined && claims.idp !== profile.idp) ||
    profile.idp !== ucsdIdp
  )
    throw new UnauthorizedException();

  const email = profile.email;
  return {
    issuer: claims.iss,
    institution: ucsdIdp,
    subject: claims.sub,
    ...(typeof email === 'string' && email.length <= 254 && isEmail(email)
      ? { email }
      : {}),
  };
}

@Injectable()
export class CilogonClientService {
  constructor(private readonly browser: BrowserPolicy) {}

  private configurationPromise: Promise<oidc.Configuration> | undefined;

  private getConfiguration(): Promise<oidc.Configuration> {
    this.configurationPromise ??= this.discover().catch((error: unknown) => {
      this.configurationPromise = undefined;
      throw error;
    });
    return this.configurationPromise;
  }

  private async discover(): Promise<oidc.Configuration> {
    const client = await import('openid-client');
    const config = await client.discovery(
      new URL(cilogonIssuer),
      process.env.CILOGON_CLIENT_ID!,
      process.env.CILOGON_CLIENT_SECRET,
      undefined,
      { timeout: 10, execute: [client.enableNonRepudiationChecks] },
    );
    if (config.serverMetadata().issuer !== cilogonIssuer) {
      throw new Error('Unexpected CILogon discovery issuer');
    }
    return config;
  }

  async buildLoginUrl(input: LoginParameters): Promise<URL> {
    const client = await import('openid-client');
    return client.buildAuthorizationUrl(await this.getConfiguration(), {
      response_type: 'code',
      redirect_uri: this.browser.callbackUrl().href,
      scope: 'openid org.cilogon.userinfo email',
      selected_idp: ucsdIdp,
      state: input.state,
      nonce: input.nonce,
      code_challenge: await client.calculatePKCECodeChallenge(
        input.pkceVerifier,
      ),
      code_challenge_method: 'S256',
    });
  }

  async exchangeCode(
    callback: URL,
    input: LoginParameters,
  ): Promise<PilotIdentity> {
    const client = await import('openid-client');
    const config = await this.getConfiguration();
    try {
      const tokens = await client.authorizationCodeGrant(config, callback, {
        expectedState: input.state,
        expectedNonce: input.nonce,
        pkceCodeVerifier: input.pkceVerifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims || claims.iss !== cilogonIssuer)
        throw new UnauthorizedException();
      const profile = await client.fetchUserInfo(
        config,
        tokens.access_token,
        claims.sub,
      );
      return requireUcsdIdentity(claims, profile);
    } catch (error) {
      if (
        (error instanceof client.ResponseBodyError &&
          error.error === 'invalid_grant') ||
        (error instanceof client.ClientError &&
          [
            'OAUTH_JWT_CLAIM_COMPARISON_FAILED',
            'OAUTH_JWT_TIMESTAMP_CHECK_FAILED',
            'OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED',
            'OAUTH_INVALID_RESPONSE',
            'OAUTH_KEY_SELECTION_FAILED',
          ].includes(error.code ?? ''))
      )
        throw new UnauthorizedException();
      throw error;
    }
  }
}
