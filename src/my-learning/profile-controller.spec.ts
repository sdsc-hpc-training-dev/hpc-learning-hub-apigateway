import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Response } from 'express';
import type { DataSource } from 'typeorm';
import { UserRole } from '../database/entities/user.entity';
import { randomToken } from '../auth/pilot/browser-policy';
import { LearnerProfileController } from './learner-profile.controller';
const user = { id: 'one', role: UserRole.LEARNER, policyEpoch: '1' };
const row = {
  display_name: 'Kim',
  revision: 1,
  address_version: 2,
  verified_at: null,
  additional_email: 'kim@example.test',
  cycle_start: new Date(),
  topics: ['python', 'unknown'],
  preferences: {},
  setup_completed_at: new Date(),
  send_window: [],
};
const original = process.env.ENABLE_LEARNING_PREFERENCES;
beforeEach(() => {
  process.env.ENABLE_LEARNING_PREFERENCES = 'true';
});
afterEach(() => {
  if (original === undefined) delete process.env.ENABLE_LEARNING_PREFERENCES;
  else process.env.ENABLE_LEARNING_PREFERENCES = original;
});
function setup() {
  const query = jest
    .fn<Promise<unknown[]>, [string, unknown[]?]>()
    .mockResolvedValue([]);
  const manager = { query };
  const db = {
    manager,
    transaction: (cb: (m: typeof manager) => unknown) => cb(manager),
  } as unknown as DataSource;
  const send = jest
    .fn<Promise<void>, [string, string]>()
    .mockResolvedValue(undefined);
  const profile = new LearnerProfileController(db, { send });
  const response = { set: jest.fn() } as unknown as Response;
  const locked = (patch: object = {}) =>
    query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ epoch: '1' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...row, ...patch }]);
  return { query, locked, send, profile, response, db };
}
it('projects only known topics and handles an unavailable or incomplete account', async () => {
  const { query, profile } = setup();
  await expect(profile.get(user)).rejects.toThrow(UnauthorizedException);
  query.mockResolvedValueOnce([row]);
  expect(await profile.get(user)).toMatchObject({
    setupComplete: true,
    preferences: { topics: ['python'] },
  });
  process.env.ENABLE_LEARNING_PREFERENCES = 'false';
  query.mockResolvedValueOnce([
    { ...row, display_name: null, cycle_start: null },
  ]);
  expect(await profile.get(user)).toMatchObject({
    setupComplete: false,
    preferences: {},
    inactivityDeadline: null,
  });
});
it('keeps historical choices separate, rejects ambiguous groups and conceals both when disabled', async () => {
  const { query, profile } = setup();
  const old = {
    ...row,
    display_name: 'Kim-L',
    preferences: {
      experience: ['new', 'few'],
      resources: ['none', 'expanse'],
      formats: ['live', 'live'],
      goals: null,
      previous: ['archive'],
    },
  };
  query.mockResolvedValue([old]);
  expect(await profile.get(user)).toMatchObject({
    displayName: null,
    previousName: 'Kim-L',
    setupComplete: false,
    preferences: {
      topics: ['python'],
      experience: [],
      resources: [],
      formats: ['live'],
      goals: [],
    },
    previousChoices: [
      { group: 'topics', values: row.topics },
      { group: 'experience', values: ['new', 'few'] },
      { group: 'resources', values: ['none', 'expanse'] },
      { group: 'formats', values: ['live', 'live'] },
      { group: 'goals', values: [] },
      { group: 'previous', values: ['archive'] },
    ],
  });
  process.env.ENABLE_LEARNING_PREFERENCES = 'false';
  const disabled = await profile.get(user);
  expect(disabled.preferences).toEqual({});
  expect(disabled).not.toHaveProperty('previousChoices');
  expect(old.preferences.formats).toEqual(['live', 'live']);
});

it('does not flag valid combinations for review', async () => {
  const { query, profile } = setup();
  query.mockResolvedValue([
    {
      ...row,
      topics: [],
      preferences: {
        resources: ['expanse', 'cloud'],
        topics: ['python', 'linux'],
      },
    },
  ]);
  expect(await profile.get(user)).not.toHaveProperty('previousChoices');
});

it('checks ownership, contact validation, optional availability and revision before a save', async () => {
  const { profile, locked } = setup();
  for (const input of [
    {},
    { displayName: 'Kim' },
    { revision: 1 },
    { revision: 1, email: null },
  ])
    expect(() => profile.save(user, input)).toThrow(BadRequestException);
  locked();
  await expect(
    profile.save(user, { revision: 2, displayName: 'Taylor' }),
  ).rejects.toThrow(ConflictException);
  for (const additionalEmail of [4, 'invalid', 'a'.repeat(255)]) {
    locked();
    await expect(
      profile.save(user, { revision: 1, additionalEmail }),
    ).rejects.toThrow(BadRequestException);
  }
  locked({ setup_completed_at: null });
  await expect(
    profile.save(user, { revision: 1, preferences: {} }),
  ).rejects.toThrow(ConflictException);
  process.env.ENABLE_LEARNING_PREFERENCES = 'false';
  locked();
  await expect(
    profile.save(user, { revision: 1, preferences: {} }),
  ).rejects.toThrow(ConflictException);
});
it.each([null, 'new@example.test', undefined])(
  'binds changes and resets proof only on address change (%s)',
  async (additionalEmail) => {
    const { profile, locked, query } = setup();
    locked().mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
    await profile.save(user, {
      revision: 1,
      displayName: ' Kim ',
      additionalEmail,
      vocabularyVersion: 'pilot-1',
      preferences: { topics: ['python'] },
    });
    expect(query.mock.calls[2]?.[0]).toContain('pg_advisory_xact_lock');
    expect(query.mock.calls[4]?.[1]).toEqual([
      'one',
      'Kim',
      additionalEmail === undefined ? row.additional_email : additionalEmail,
      { topics: ['python'] },
      additionalEmail !== undefined,
    ]);
  },
);
it('requires a current unconfirmed address, an enabled sink and a valid resend window', async () => {
  const { profile, locked, send, response, db } = setup();
  const issue = () => profile.issue(user, { addressVersion: 2 }, response);
  await expect(
    new LearnerProfileController(db).issue(
      user,
      { addressVersion: 2 },
      response,
    ),
  ).rejects.toThrow(ServiceUnavailableException);
  for (const patch of [
    { additional_email: null },
    { address_version: 1 },
    { verified_at: new Date() },
    { display_name: null },
  ]) {
    locked(patch);
    await expect(issue()).rejects.toThrow(ConflictException);
  }
  const now = new Date();
  locked({ send_window: [now] }).mockResolvedValueOnce([{ now }]);
  await expect(issue()).rejects.toMatchObject({ status: 429 });
  expect(send).not.toHaveBeenCalled();
  locked().mockResolvedValueOnce([{ now }]);
  await issue();
  expect(send.mock.calls[0]?.[0]).toBe(row.additional_email);
  expect(send.mock.calls[0]?.[1]).toMatch(/^#confirm=.+&version=2$/);
  send.mockRejectedValueOnce(new Error('offline'));
  locked().mockResolvedValueOnce([{ now }]);
  await expect(issue()).rejects.toThrow(ServiceUnavailableException);
});
it('only consumes an unexpired link once for the same address version', async () => {
  const { profile, locked } = setup();
  const proof = randomToken();
  await expect(profile.confirm(user, { proof: 1 })).rejects.toThrow(
    BadRequestException,
  );
  await expect(profile.confirm(user, { proof: 'short' })).rejects.toThrow(
    BadRequestException,
  );
  locked();
  await expect(
    profile.confirm(user, { proof, addressVersion: 1 }),
  ).rejects.toThrow(ConflictException);
  locked().mockResolvedValueOnce([{}]);
  await expect(
    profile.confirm(user, { proof, addressVersion: 2 }),
  ).resolves.toBeUndefined();
  locked();
  await expect(
    profile.confirm(user, { proof, addressVersion: 2 }),
  ).rejects.toThrow(BadRequestException);
});
