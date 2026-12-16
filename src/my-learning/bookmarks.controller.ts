import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  ConflictException,
  BadRequestException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { CurrentUserIdentity } from '../auth/decorators/current-user.decorator';
import { PilotSessionGuard } from '../auth/pilot/pilot-session.guard';
import { LearnerActivityInterceptor } from '../auth/pilot/learner-activity.interceptor';
import { Collections } from './collections';
import { BookmarkResponseDto } from './dto/bookmark-response.dto';
import { MyLearningService } from './my-learning.service';

@Controller('me')
@UseGuards(PilotSessionGuard)
@UseInterceptors(LearnerActivityInterceptor)
export class BookmarksController {
  constructor(
    private readonly myLearningService: MyLearningService,
    private readonly collections: Collections,
  ) {}

  @Get('bookmarks')
  findAll(
    @CurrentUser() user: CurrentUserIdentity,
  ): Promise<BookmarkResponseDto[]> {
    return this.myLearningService.findBookmarks(user.id);
  }

  @Post('collections/query')
  @HttpCode(200)
  query(@CurrentUser() user: CurrentUserIdentity, @Body() input: unknown) {
    return this.collections.query(user.id, input);
  }
  @Put('collections/:kind/:id')
  set(
    @CurrentUser() user: CurrentUserIdentity,
    @Param('kind') kind: string,
    @Param('id') id: string,
    @Body() input: unknown,
  ) {
    return this.collections.set(user.id, kind, id, input);
  }
  @Post('bookmarks')
  create(
    @CurrentUser() user: CurrentUserIdentity,
    @Body() input: Record<string, unknown>,
  ) {
    if (
      !input ||
      typeof input.materialId !== 'string' ||
      Object.keys(input).some((k) => !['materialId', 'revision'].includes(k))
    )
      throw new BadRequestException();
    if (input.revision === undefined) throw new ConflictException();
    return this.collections.set(user.id, 'material', input.materialId, {
      revision: input.revision,
      saved: true,
    });
  }
  @Delete('bookmarks/:materialId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async delete(
    @CurrentUser() user: CurrentUserIdentity,
    @Param('materialId') id: string,
    @Body() input: Record<string, unknown>,
  ) {
    if (input?.revision === undefined) throw new ConflictException();
    await this.collections.set(user.id, 'material', id, {
      revision: input.revision,
      saved: false,
    });
  }
}
