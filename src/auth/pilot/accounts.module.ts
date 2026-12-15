import { Module } from '@nestjs/common';
import { AccountsController } from './accounts.controller';
import { AccountsRepository } from './accounts.repository';
import { BrowserPolicy } from './browser-policy';
import { CilogonClientService } from './cilogon.service';
import { LearnerActivityInterceptor } from './learner-activity.interceptor';
import { PilotSessionGuard } from './pilot-session.guard';

@Module({
  controllers: [AccountsController],
  providers: [
    AccountsRepository,
    BrowserPolicy,
    CilogonClientService,
    PilotSessionGuard,
    LearnerActivityInterceptor,
  ],
  exports: [
    AccountsRepository,
    BrowserPolicy,
    PilotSessionGuard,
    LearnerActivityInterceptor,
  ],
})
export class AccountsModule {}
