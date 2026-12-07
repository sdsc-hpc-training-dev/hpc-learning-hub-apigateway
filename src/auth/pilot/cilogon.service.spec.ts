import { UnauthorizedException } from '@nestjs/common';
import { cilogonIssuer, requireUcsdIdentity } from './cilogon.service';

const claims = { iss: cilogonIssuer, sub: 'local-subject' };
const profile = { sub: claims.sub, idp: 'urn:mace:incommon:ucsd.edu' };
const identity = { issuer: cilogonIssuer, subject: claims.sub };

it('accepts verified UCSD SSO without an affiliation or email claim', () => {
  expect(requireUcsdIdentity(claims, profile)).toEqual(identity);
});

it.each(['affiliate@ucsd.edu', 'alum@ucsd.edu', 'member@other.edu'])(
  'ignores the optional affiliation claim %p',
  (affiliation) => {
    const withAffiliation = { ...profile, affiliation };
    expect(requireUcsdIdentity(claims, withAffiliation)).toEqual(identity);
  },
);

it.each([
  undefined,
  'urn:mace:incommon:ucsd.edu.evil',
  'http://google.com/accounts/o8/id',
])(
  'denies another or missing IdP even with a UCSD email address: %p',
  (idp) => {
    const untrustedProfile = { ...profile, idp, email: 'learner@ucsd.edu' };
    expect(() => requireUcsdIdentity(claims, untrustedProfile)).toThrow(
      UnauthorizedException,
    );
  },
);

it('requires the exact CILogon issuer and subject binding', () => {
  expect(() =>
    requireUcsdIdentity({ ...claims, iss: `${cilogonIssuer}/` }, profile),
  ).toThrow(UnauthorizedException);
  expect(() => requireUcsdIdentity({ ...claims, sub: '' }, profile)).toThrow(
    UnauthorizedException,
  );
  expect(() =>
    requireUcsdIdentity(claims, { ...profile, sub: 'another' }),
  ).toThrow(UnauthorizedException);
  expect(() =>
    requireUcsdIdentity(claims, { ...profile, iss: 'https://evil.test' }),
  ).toThrow(UnauthorizedException);
});
