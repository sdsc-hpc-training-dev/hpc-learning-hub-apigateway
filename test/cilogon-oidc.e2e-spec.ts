import { generateKeyPairSync, sign } from 'node:crypto';
import { BrowserPolicy } from '../src/auth/pilot/browser-policy';
import {
  CilogonClientService,
  cilogonIssuer,
} from '../src/auth/pilot/cilogon.service';

const run = process.env.PILOT_TEST_OIDC === '1' ? describe : describe.skip;
const redirectUri =
  'https://learning-hub.example.test/api/v1/auth/cilogon/callback';
const input = {
  state: 's'.repeat(43),
  nonce: 'n'.repeat(43),
  pkceVerifier: 'p'.repeat(43),
};
const subject = 'http://cilogon.org/serverA/users/fake';
const clientId = 'local-fake-client';
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const { privateKey: untrusted } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

function jwt(claims: Record<string, unknown>, signingKey = privateKey): string {
  const encode = (input: object) =>
    Buffer.from(JSON.stringify(input)).toString('base64url');
  const input = `${encode({ alg: 'RS256', kid: 'test' })}.${encode(claims)}`;
  return `${input}.${sign('sha256', Buffer.from(input), signingKey).toString('base64url')}`;
}

function tokenForm(body: RequestInit['body']): URLSearchParams {
  if (typeof body !== 'string' && !(body instanceof URLSearchParams)) {
    throw new Error('Expected a URL-encoded token exchange');
  }
  return new URLSearchParams(body);
}

function mockProvider(change: string) {
  const calls: string[] = [];
  const respond = (url: RequestInfo | URL, options?: RequestInit): Response => {
    const path = new URL(url as URL).pathname;
    calls.push(path);
    switch (path) {
      case '/.well-known/openid-configuration':
        return Response.json({
          issuer: cilogonIssuer,
          authorization_endpoint: `${cilogonIssuer}/authorize`,
          token_endpoint: `${cilogonIssuer}/token`,
          userinfo_endpoint: `${cilogonIssuer}/userinfo`,
          jwks_uri: `${cilogonIssuer}/keys`,
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
        });
      case '/token': {
        const form = tokenForm(options?.body);
        expect(form.get('code_verifier')).toBe(input.pkceVerifier);
        expect(form.get('redirect_uri')).toBe(redirectUri);
        expect(form.get('code')).toBe('local-code');
        expect(form.get('client_secret')).toBe('local-fake-secret');
        const time = Math.floor(Date.now() / 1000);
        const token = jwt(
          {
            iss:
              change === 'issuer'
                ? 'https://not-cilogon.example.test'
                : cilogonIssuer,
            sub: subject,
            aud: change === 'audience' ? 'wrong-client' : clientId,
            nonce: change === 'nonce' ? 'wrong-nonce' : input.nonce,
            iat: time,
            exp: change === 'expired' ? time - 1000 : time + 300,
          },
          change === 'signature' ? untrusted : privateKey,
        );
        return Response.json({
          access_token: 'local-access',
          token_type: 'Bearer',
          id_token: token,
        });
      }
      case '/keys':
        return Response.json({
          keys: [
            {
              ...publicKey.export({ format: 'jwk' }),
              kid: 'test',
              alg: 'RS256',
            },
          ],
        });
      case '/userinfo':
        expect(new Headers(options?.headers).get('Authorization')).toBe(
          'Bearer local-access',
        );
        return Response.json({
          sub: change === 'userinfo-subject' ? 'wrong-subject' : subject,
          ...(change === 'userinfo-no-idp'
            ? {}
            : {
                idp:
                  change === 'userinfo-other-idp'
                    ? 'http://google.com/accounts/o8/id'
                    : 'urn:mace:incommon:ucsd.edu',
              }),
        });
      default:
        throw new Error('Unexpected fake endpoint');
    }
  };
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation((url, options) =>
      Promise.resolve(respond(url, options)),
    );
  return { calls };
}

run('real OIDC client with a locally signed fake provider', () => {
  const env = process.env;
  beforeEach(() => {
    process.env = {
      ...env,
      CILOGON_CLIENT_ID: clientId,
      CILOGON_CLIENT_SECRET: 'local-fake-secret',
      CILOGON_REDIRECT_URI: redirectUri,
    };
  });
  afterEach(() => {
    process.env = env;
    jest.restoreAllMocks();
  });

  function callback(state = input.state): URL {
    return new URL(`${redirectUri}?code=local-code&state=${state}`);
  }

  it('accepts verified UCSD UserInfo without affiliation, with S256 and subject binding', async () => {
    const { calls } = mockProvider('valid');
    const service = new CilogonClientService(new BrowserPolicy());
    const url = await service.buildLoginUrl(input);
    expect(url.origin).toBe(cilogonIssuer);
    expect(url.searchParams.get('scope')).toBe(
      'openid org.cilogon.userinfo email',
    );
    expect(url.searchParams.get('selected_idp')).toBe(
      'urn:mace:incommon:ucsd.edu',
    );
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );
    expect(url.searchParams.get('nonce')).toBe(input.nonce);
    expect(url.searchParams.has('client_secret')).toBe(false);
    await expect(service.exchangeCode(callback(), input)).resolves.toEqual({
      issuer: cilogonIssuer,
      institution: 'urn:mace:incommon:ucsd.edu',
      subject,
    });
    expect(calls).toEqual([
      '/.well-known/openid-configuration',
      '/token',
      '/keys',
      '/userinfo',
    ]);
  });

  it.each([
    'state',
    'nonce',
    'issuer',
    'audience',
    'expired',
    'signature',
    'userinfo-subject',
    'userinfo-no-idp',
    'userinfo-other-idp',
  ])('fails closed for invalid %s', async (change) => {
    const { calls } = mockProvider(change);
    const service = new CilogonClientService(new BrowserPolicy());
    await expect(
      service.exchangeCode(
        callback(change === 'state' ? 'wrong' : input.state),
        input,
      ),
    ).rejects.toMatchObject({ status: 401 });
    if (change === 'state') expect(calls).not.toContain('/token');
    if (!change.startsWith('userinfo')) {
      expect(calls).not.toContain('/userinfo');
    }
  });
});
