import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Collections } from './collections';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { CurrentUserIdentity } from '../auth/decorators/current-user.decorator';
import { PilotSessionGuard } from '../auth/pilot/pilot-session.guard';
import { LearnerActivityInterceptor } from '../auth/pilot/learner-activity.interceptor';
import { PersonalLearningPathResponseDto } from './dto/personal-learning-path-response.dto';
import { MyLearningService } from './my-learning.service';

@Controller('me/learning-paths')
@UseGuards(PilotSessionGuard)
@UseInterceptors(LearnerActivityInterceptor)
export class MyLearningController {
  constructor(
    private readonly myLearningService: MyLearningService,
    private readonly collections: Collections,
  ) {}

  @Get()
  findAll(
    @CurrentUser() user: CurrentUserIdentity,
  ): Promise<PersonalLearningPathResponseDto[]> {
    return this.myLearningService.findAll(user.id);
  }

  @Post()
  async create(
    @CurrentUser() user: CurrentUserIdentity,
    @Body() input: unknown,
  ): Promise<PersonalLearningPathResponseDto> {
    return this.myLearningService.findOne(
      user.id,
      await this.collections.savePath(user.id, input),
    );
  }

  @Get(':pathId')
  findOne(
    @CurrentUser() user: CurrentUserIdentity,
    @Param('pathId', new ParseUUIDPipe()) pathId: string,
  ): Promise<PersonalLearningPathResponseDto> {
    return this.myLearningService.findOne(user.id, pathId);
  }

  @Patch(':pathId')
  async update(
    @CurrentUser() user: CurrentUserIdentity,
    @Param('pathId', new ParseUUIDPipe()) pathId: string,
    @Body() input: unknown,
  ): Promise<PersonalLearningPathResponseDto> {
    return this.myLearningService.findOne(
      user.id,
      await this.collections.savePath(user.id, input, pathId),
    );
  }

  @Delete(':pathId')
  @HttpCode(HttpStatus.NO_CONTENT)
  delete(
    @CurrentUser() user: CurrentUserIdentity,
    @Param('pathId', new ParseUUIDPipe()) pathId: string,
    @Body() input: unknown,
  ): Promise<void> {
    return this.collections.deletePath(user.id, pathId, input);
  }
}
