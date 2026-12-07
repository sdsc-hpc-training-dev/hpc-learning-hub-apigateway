import {
  Body,
  Controller,
  Get,
  Patch,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsString,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { DataSource } from 'typeorm';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { CurrentUserIdentity } from '../auth/decorators/current-user.decorator';
import { LearnerActivityInterceptor } from '../auth/pilot/learner-activity.interceptor';
import { PilotSessionGuard } from '../auth/pilot/pilot-session.guard';

const topics = [
  'hpc-basics',
  'batch-jobs',
  'gpu-computing',
  'containers',
  'data-management',
  'machine-learning',
] as const;
type Topic = (typeof topics)[number];

export class LearnerProfileInput {
  @ValidateIf((_input: unknown, value: unknown) => value !== null)
  @IsString()
  @MaxLength(80)
  @Matches(/^[^\p{Cc}]*$/u)
  @Matches(/\S/u)
  displayName!: string | null;

  @IsArray()
  @ArrayMaxSize(topics.length)
  @ArrayUnique()
  @IsIn(topics, { each: true })
  topics!: Topic[];
}

interface LearnerProfile {
  displayName: string | null;
  email: string | null;
  topics: Topic[];
  setupComplete: boolean;
}

const fields = `display_name AS "displayName", email, topics,
  setup_completed_at IS NOT NULL AS "setupComplete"`;

@Controller('me/profile')
@UseGuards(PilotSessionGuard)
@UseInterceptors(LearnerActivityInterceptor)
export class LearnerProfileController {
  constructor(private readonly database: DataSource) {}

  @Get()
  async get(@CurrentUser() user: CurrentUserIdentity): Promise<LearnerProfile> {
    const rows: LearnerProfile[] = await this.database.query(
      `SELECT ${fields} FROM public.learner_profiles WHERE user_id = $1`,
      [user.id],
    );
    return (
      rows[0] ?? {
        displayName: null,
        email: null,
        topics: [],
        setupComplete: false,
      }
    );
  }

  @Patch()
  async save(
    @CurrentUser() user: CurrentUserIdentity,
    @Body() input: LearnerProfileInput,
  ): Promise<LearnerProfile> {
    const rows: LearnerProfile[] = await this.database.query(
      `INSERT INTO public.learner_profiles (user_id, display_name, topics, setup_completed_at)
       VALUES ($1, $2, $3, statement_timestamp())
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name,
         topics = EXCLUDED.topics, setup_completed_at = EXCLUDED.setup_completed_at
       RETURNING ${fields}`,
      [user.id, input.displayName?.trim() ?? null, input.topics],
    );
    return rows[0]!;
  }
}
