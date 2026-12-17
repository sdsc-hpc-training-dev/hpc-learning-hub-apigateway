import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Inject,
  Optional,
  Patch,
  Post,
  Res,
  ServiceUnavailableException,
  UseGuards,
  UseInterceptors,
  UnauthorizedException,
} from '@nestjs/common';
import type { Response } from 'express';
import { isEmail } from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';
import {
  CurrentUser,
  type CurrentUserIdentity,
} from '../auth/decorators/current-user.decorator';
import { LearnerActivityInterceptor } from '../auth/pilot/learner-activity.interceptor';
import { PilotSessionGuard } from '../auth/pilot/pilot-session.guard';
import {
  randomToken,
  tokenHash,
  isOpaqueToken,
} from '../auth/pilot/browser-policy';
import { requireAdmittedEpoch } from '../auth/pilot/institution-policy';
import { deadline } from '../account-lifecycle/lifecycle';
import { preferredName, applyPreferences, retryAfter } from './profile-policy';
import {
  normalizeName,
  validName,
  vocabularyVersion,
  vocabulary,
  type Choices,
} from './vocabulary';

export const CONFIRMATION_SINK = Symbol('confirmation-sink');
interface Sink {
  send(address: string, fragment: string): Promise<void>;
}
interface Row {
  display_name: string | null;
  setup_completed_at: Date | null;
  email: string | null;
  additional_email: string | null;
  address_version: number;
  verified_at: Date | null;
  revision: number;
  cycle_start: Date | null;
  preferences: Choices;
  topics: string[];
  send_window: Date[];
  now: Date;
}
function enabled() {
  return process.env.ENABLE_LEARNING_PREFERENCES === 'true';
}
function reviewedChoices(row: Row) {
  const current: Choices = {};
  const previous: { group: string; values: string[] }[] = [];
  const stored = { topics: row.topics, ...row.preferences };
  for (const [group, raw] of Object.entries(stored)) {
    const values: unknown = raw;
    const allowed = new Set(
      Object.keys(
        Object.entries(vocabulary).find(([key]) => key === group)?.[1] ?? {},
      ),
    );
    const options = Array.isArray(values)
      ? values.filter((v: unknown): v is string => typeof v === 'string')
      : [];
    const known = options.filter((v) => allowed.has(v));
    const conflict =
      known.length > 1 &&
      (group === 'experience' ||
        (group === 'resources' && known.includes('none')));
    if (allowed.size)
      Object.assign(current, { [group]: conflict ? [] : [...new Set(known)] });
    if (
      !Array.isArray(values) ||
      values.length !== new Set(known).size ||
      conflict ||
      !allowed.size
    )
      previous.push({ group, values: options });
  }
  return {
    preferences: current,
    ...(previous.length ? { previousChoices: previous } : {}),
  };
}
function project(row: Row) {
  const displayName = normalizeName(row.display_name ?? '');
  return {
    displayName: validName(displayName) ? displayName : null,
    email: row.email,
    additionalEmail: row.additional_email,
    addressVersion: row.address_version,
    additionalVerified: !!row.verified_at,
    revision: row.revision,
    setupComplete: !!row.setup_completed_at && validName(displayName),
    inactivityDeadline: row.cycle_start ? deadline(row.cycle_start) : null,
    preferencesAvailable: enabled(),
    vocabularyVersion,
    ...(!validName(displayName) && row.display_name
      ? { previousName: row.display_name }
      : {}),
    ...(enabled() ? reviewedChoices(row) : { preferences: {} }),
  };
}
export function bodyFields(
  input: unknown,
  allowed: string[],
): Record<string, unknown> {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !allowed.includes(k))
  )
    throw new BadRequestException();
  return input as Record<string, unknown>;
}
async function read(db: EntityManager, id: string, lock = false): Promise<Row> {
  // Serialize address replacement and confirmation with the notice worker.
  if (lock)
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [
      id,
    ]);
  const rows: Row[] = await db.query(
    `SELECT display_name,email,topics,setup_completed_at,additional_email,
 address_version,verified_at,revision,cycle_start,preferences,send_window,clock_timestamp() AS now
 FROM public.learner_profiles WHERE user_id=$1 ` + (lock ? 'FOR UPDATE' : ' '),
    [id],
  );
  if (!rows[0]) throw new UnauthorizedException();
  return rows[0];
}
@Controller('me/profile')
@UseGuards(PilotSessionGuard)
@UseInterceptors(LearnerActivityInterceptor)
export class LearnerProfileController {
  constructor(
    private readonly database: DataSource,
    @Optional() @Inject(CONFIRMATION_SINK) private readonly sink?: Sink,
  ) {}
  @Get()
  async get(@CurrentUser() user: CurrentUserIdentity) {
    return project(await read(this.database.manager, user.id));
  }

  @Patch()
  save(@CurrentUser() user: CurrentUserIdentity, @Body() raw: unknown) {
    const body = bodyFields(raw, [
      'revision',
      'displayName',
      'additionalEmail',
      'preferences',
      'vocabularyVersion',
    ]);
    if (
      !Number.isSafeInteger(body.revision) ||
      ![body.displayName, body.additionalEmail, body.preferences].some(
        (v) => v !== undefined,
      )
    )
      throw new BadRequestException();
    return this.database.transaction(async (db) => {
      await requireAdmittedEpoch(db, user.policyEpoch);
      const previous = await read(db, user.id, true);
      if (previous.revision !== body.revision) throw new ConflictException();
      const name = preferredName(
        body.displayName === undefined
          ? previous.display_name
          : body.displayName,
      );
      let additional = previous.additional_email;
      if (body.additionalEmail !== undefined) {
        if (
          body.additionalEmail !== null &&
          typeof body.additionalEmail !== 'string'
        )
          throw new BadRequestException();
        additional = body.additionalEmail?.trim() || null;
        if (additional && (additional.length > 254 || !isEmail(additional)))
          throw new BadRequestException();
      }
      if (
        body.preferences !== undefined &&
        (!enabled() || !project(previous).setupComplete)
      )
        throw new ConflictException();
      const prefs =
        body.preferences === undefined
          ? previous.preferences
          : applyPreferences(
              previous.preferences,
              body.preferences,
              body.vocabularyVersion,
            );
      const changed = additional !== previous.additional_email;
      await db.query(
        `UPDATE public.learner_profiles SET display_name=$2,additional_email=$3,
 setup_completed_at=coalesce(setup_completed_at,clock_timestamp()),revision=revision+1,
 preferences=$4,address_version=address_version+CASE WHEN $5 THEN 1 ELSE 0 END,
 verified_at=CASE WHEN $5 THEN NULL ELSE verified_at END,
 proof_hash=CASE WHEN $5 THEN NULL ELSE proof_hash END,
 proof_issued_at=CASE WHEN $5 THEN NULL ELSE proof_issued_at END WHERE user_id=$1`,
        [user.id, name, additional, prefs, changed],
      );
      return project(await read(db, user.id));
    });
  }

  @Post('verification')
  @HttpCode(202)
  async issue(
    @CurrentUser() user: CurrentUserIdentity,
    @Body() raw: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const { addressVersion } = bodyFields(raw, ['addressVersion']);
    if (!this.sink) throw new ServiceUnavailableException();
    const token = randomToken();
    const address = await this.database.transaction(async (db) => {
      await requireAdmittedEpoch(db, user.policyEpoch);
      const row = await read(db, user.id, true);
      if (
        !row.additional_email ||
        row.verified_at ||
        row.address_version !== addressVersion ||
        !project(row).setupComplete
      )
        throw new ConflictException();
      const time: { now: Date }[] = await db.query(
        'SELECT clock_timestamp() AS now',
      );
      const now = time[0]!.now;
      const wait = retryAfter(row.send_window, now.getTime());
      if (wait) {
        response.set('Retry-After', String(wait));
        throw new HttpException('Try again later', 429);
      }
      await db.query(
        `UPDATE public.learner_profiles SET proof_hash=$2,proof_issued_at=$3,
 send_window=array_append(ARRAY(SELECT t FROM unnest(send_window) t WHERE t>$3::timestamptz-interval '1 hour'),$3)
 WHERE user_id=$1`,
        [user.id, tokenHash(token), now],
      );
      return row.additional_email;
    });
    try {
      await this.sink.send(
        address,
        '#confirm=' + token + '&version=' + String(addressVersion),
      );
    } catch {
      throw new ServiceUnavailableException();
    }
  }

  @Post('verification/confirm')
  @HttpCode(204)
  async confirm(
    @CurrentUser() user: CurrentUserIdentity,
    @Body() raw: unknown,
  ) {
    const { addressVersion, proof } = bodyFields(raw, [
      'addressVersion',
      'proof',
    ]);
    if (typeof proof !== 'string' || !isOpaqueToken(proof))
      throw new BadRequestException();
    await this.database.transaction(async (db) => {
      await requireAdmittedEpoch(db, user.policyEpoch);
      const row = await read(db, user.id, true);
      if (row.address_version !== addressVersion) throw new ConflictException();
      const confirmed: unknown[] = await db.query(
        `WITH consumed AS (
 UPDATE public.learner_profiles SET verified_at=clock_timestamp(),proof_hash=NULL,proof_issued_at=NULL,revision=revision+1
 WHERE user_id=$1 AND proof_hash=$2 AND proof_issued_at+interval '1 hour'>clock_timestamp()
 AND verified_at IS NULL AND additional_email IS NOT NULL RETURNING user_id) SELECT 1 FROM consumed`,
        [user.id, tokenHash(proof)],
      );
      if (!confirmed.length) throw new BadRequestException();
    });
  }
}
