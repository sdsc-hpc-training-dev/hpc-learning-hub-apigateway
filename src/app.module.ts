import 'dotenv/config';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AccountsModule } from './auth/pilot/accounts.module';
import { DatabaseModule } from './database/database.module';
import { LearningPathsModule } from './learning-paths/learning-paths.module';
import { MyLearningModule } from './my-learning/my-learning.module';
import { ObservabilityModule } from './observability/observability.module';
import { TrainingLibraryModule } from './training-library/training-library.module';
import { accountsEnabled } from './configuration/feature-flags';
import { FeedbackModule } from './feedback/feedback.module';
import { BugReportsModule } from './bug-reports/bug-reports.module';

const accountModules = accountsEnabled()
  ? [AccountsModule, MyLearningModule]
  : [];

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      cache: true,
    }),
    DatabaseModule,
    LearningPathsModule,
    TrainingLibraryModule,
    ObservabilityModule,
    FeedbackModule,
    BugReportsModule,
    ...accountModules,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
