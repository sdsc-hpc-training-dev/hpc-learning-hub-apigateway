import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { concatMap, type Observable } from 'rxjs';
import { AccountsRepository } from './accounts.repository';
import type { PilotRequest } from './pilot-session.guard';

@Injectable()
export class LearnerActivityInterceptor implements NestInterceptor {
  constructor(private readonly accounts: AccountsRepository) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<PilotRequest>();
    const session = request.pilotSession;
    const activity =
      request.method === 'GET'
        ? request.get('X-Learning-Hub-Activity') === '1'
        : ['POST', 'PATCH', 'DELETE'].includes(request.method);
    if (!activity || !session) return next.handle();

    return next.handle().pipe(
      concatMap(async (result: unknown) => {
        await this.accounts.touchSession(session.tokenHash);
        return result;
      }),
    );
  }
}
