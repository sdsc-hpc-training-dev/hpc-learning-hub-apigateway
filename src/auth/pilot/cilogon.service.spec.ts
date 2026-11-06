import { UnauthorizedException } from '@nestjs/common';
import { cilogonIssuer, requireUcsdIdentity } from './cilogon.service';

const claims = { iss: cilogonIssuer, sub: 'local-subject' };
const profile = { sub: claims.sub, idp: 'urn:mace:incommon:ucsd.edu' };

it.each(['student', 'faculty', 'staff', 'employee', 'member'])(
  'accepts the exact UCSD %s affiliation in a semicolon list',
  (role) => {
    expect(
      requireUcsdIdentity(claims, {
        ...profile,
        affiliation: `alum@other.edu; ${role}@ucsd.edu`,
      }),
    ).toEqual({ issuer: cilogonIssuer, subject: claims.sub });
  },
);

it.each([
  undefined,
  null,
  '',
  ['staff@ucsd.edu'],
  'alum@ucsd.edu',
  'staff',
  'staff@UCSD.edu',
  'staff@ucsd.edu.example',
  'staff@example.ucsd.edu',
  'staff@ucsd.edu,member@ucsd.edu',
  'staff@ucsd.edu;;member@ucsd.edu',
  'member@ucsd.edu;invalid',
  'member@ucsd.edu;staff@',
  'member@ucsd.edu;@other.edu',
  'member@ucsd.edu;staff@other@edu',
  'member@ucsd.edu;1staff@other.edu',
  'member@ucsd.edu;staff@localhost',
  'member@ucsd.edu;staff@other..edu',
  'member@ucsd.edu;staff@-other.edu',
  'member@ucsd.edu;staff@other-.edu',
  'x'.repeat(2049),
])(
  'denies missing, malformed, or out-of-scope affiliation %p',
  (affiliation) => {
    expect(() =>
      requireUcsdIdentity(claims, { ...profile, affiliation }),
    ).toThrow(UnauthorizedException);
  },
);

it('requires the exact issuer, subject binding, and IdP even with a valid affiliation', () => {
  const eligible = { ...profile, affiliation: 'member@ucsd.edu' };
  expect(() =>
    requireUcsdIdentity({ ...claims, iss: `${cilogonIssuer}/` }, eligible),
  ).toThrow(UnauthorizedException);
  expect(() => requireUcsdIdentity({ ...claims, sub: '' }, eligible)).toThrow(
    UnauthorizedException,
  );
  expect(() =>
    requireUcsdIdentity(claims, { ...eligible, sub: 'another' }),
  ).toThrow(UnauthorizedException);
  expect(() =>
    requireUcsdIdentity(claims, { ...eligible, idp: undefined }),
  ).toThrow(UnauthorizedException);
  expect(() =>
    requireUcsdIdentity(claims, { ...eligible, idp: `${profile.idp}.evil` }),
  ).toThrow(UnauthorizedException);
  expect(() =>
    requireUcsdIdentity(claims, { ...eligible, iss: 'https://evil.test' }),
  ).toThrow(UnauthorizedException);
});
