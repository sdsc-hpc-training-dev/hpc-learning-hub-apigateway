import { Module } from '@nestjs/common';
import { AccountsModule } from '../auth/pilot/accounts.module';
import { MyLearningController } from './my-learning.controller';
import { MyLearningService } from './my-learning.service';
import { MyLearningRepository } from './persistence/my-learning.repository';
import { BookmarksController } from './bookmarks.controller';
import { LearnerProfileController } from './learner-profile.controller';

@Module({
  imports: [AccountsModule],
  controllers: [
    MyLearningController,
    BookmarksController,
    LearnerProfileController,
  ],
  providers: [MyLearningService, MyLearningRepository],
})
export class MyLearningModule {}
