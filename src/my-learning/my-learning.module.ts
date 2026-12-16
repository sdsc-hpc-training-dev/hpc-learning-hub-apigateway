import { Collections } from './collections';
import { Module } from '@nestjs/common';
import { AccountsModule } from '../auth/pilot/accounts.module';
import { MyLearningController } from './my-learning.controller';
import { MyLearningService } from './my-learning.service';
import { MyLearningRepository } from './persistence/my-learning.repository';
import { BookmarksController } from './bookmarks.controller';
import {
  LearnerProfileController,
  CONFIRMATION_SINK,
} from './learner-profile.controller';

@Module({
  imports: [AccountsModule],
  controllers: [
    MyLearningController,
    BookmarksController,
    LearnerProfileController,
  ],
  providers: [
    Collections,
    MyLearningService,
    MyLearningRepository,
    { provide: CONFIRMATION_SINK, useValue: null },
  ],
})
export class MyLearningModule {}
