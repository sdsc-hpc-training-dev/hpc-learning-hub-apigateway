import { Injectable, UnauthorizedException } from '@nestjs/common';
import type * as oidc from 'openid-client';
import { BrowserPolicy } from './browser-policy';

export const cilogonIssuer = 'https://cilogon.org';
const ucsdIdp = 'urn:mace:incommon:ucsd.edu';
const eligibleAffiliation =
  /^(student|faculty|staff|employee|member)@ucsd\.edu$/;

function isScopedAffiliation(value: string): boolean {
  const [role, domain, extra] = value.split('@');
  if (
    !role ||
    !domain ||
    extra !== undefined ||
    !/^[a-zA-Z][a-zA-Z0-9-]*$/.test(role)
  ) {
    return false;
  }
  const labels = domain.split('.');
  return (
    labels.length > 1 &&
    labels.every(
      (label) =>
        /^[A-Za-z0-9-]{1,63}$/.test(label) &&
        !label.startsWith('-') &&
        !label.endsWith('-'),
    )
  );
}

interface LoginParameters {
  state: string;
  nonce: string;
  pkceVerifier: string;
}

export interface PilotIdentity {
  issuer: typeof cilogonIssuer;
  subject: string;
}

export function requireUcsdIdentity(
  claims: { iss?: unknown; sub?: unknown },
  profile: {
    iss?: unknown;
    sub?: unknown;
    idp?: unknown;
    affiliation?: unknown;
  },
): PilotIdentity {
  if (
    claims.iss !== cilogonIssuer ||
    typeof claims.sub !== 'string' ||
    !/^[\x21-\x7e]{1,255}$/.test(claims.sub) ||
    profile.sub !== claims.sub ||
    (profile.iss !== undefined && profile.iss !== claims.iss) ||
    profile.idp !== ucsdIdp ||
    typeof profile.affiliation !== 'string' ||
    profile.affiliation.length > 2048
  )
    throw new UnauthorizedException();

  const scopes = profile.affiliation.split(';').map((value) => value.trim());
  if (
    !scopes.every(isScopedAffiliation) ||
    !scopes.some((value) => eligibleAffiliation.test(value))
  )
    throw new UnauthorizedException();

  return { issuer: claims.iss, subject: claims.sub };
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
      scope: 'openid org.cilogon.userinfo',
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
