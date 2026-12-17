import {
  type CanActivate,
  ConflictException,
  ForbiddenException,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../decorators/current-user.decorator';
import type { UserResponseDto } from '../../users/dto/user-response.dto';
import { AccountsRepository } from './accounts.repository';
import {
  BrowserPolicy,
  protectAccountResponse,
  readSessionHash,
} from './browser-policy';

export interface PilotRequest extends AuthenticatedRequest {
  pilotSession?: {
    tokenHash: string;
    browserBindingHash: string;
    user: UserResponseDto & { sessionContext: string };
  };
}

export const SessionMode = Reflector.createDecorator<'passive' | 'logout'>();

@Injectable()
export class PilotSessionGuard implements CanActivate {
  constructor(
    private readonly accounts: AccountsRepository,
    private readonly browser: BrowserPolicy,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<PilotRequest>();
    const response = http.getResponse<Response>();
    protectAccountResponse(response);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      this.browser.assertMutationOrigin(request);
    }
    const tokenHash = readSessionHash(request);
    const session = tokenHash && (await this.accounts.findSession(tokenHash));
    const mode = this.reflector.get(SessionMode, context.getHandler());
    if (!tokenHash || !session) {
      if (mode === 'logout') return true;
      throw new UnauthorizedException();
    }
    const { browserBindingHash, policyEpoch, ...user } = session;
    if (
      mode !== 'passive' &&
      request.get('X-Learning-Hub-Session') !== user.sessionContext
    ) {
      response.set('X-Learning-Hub-Session-Mismatch', '1');
      throw new ConflictException('Session context changed');
    }
    if (
      !mode &&
      !request.path.startsWith('/api/v1/me/profile') &&
      !(await this.accounts.setupComplete(user.id))
    ) {
      throw new ForbiddenException({ reason: 'setup_required' });
    }
    request.currentUser = { id: user.id, role: user.role, policyEpoch };
    request.pilotSession = { tokenHash, browserBindingHash, user };
    return true;
  }
}
