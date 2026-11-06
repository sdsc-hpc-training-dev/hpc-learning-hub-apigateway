import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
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
  pilotSession?: { tokenHash: string; user: UserResponseDto };
}

@Injectable()
export class PilotSessionGuard implements CanActivate {
  constructor(
    private readonly accounts: AccountsRepository,
    private readonly browser: BrowserPolicy,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<PilotRequest>();
    protectAccountResponse(http.getResponse<Response>());
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      this.browser.assertMutationOrigin(request);
    }
    const tokenHash = readSessionHash(request);
    const user = tokenHash && (await this.accounts.findSession(tokenHash));
    if (!tokenHash || !user) throw new UnauthorizedException();
    request.currentUser = { id: user.id, role: user.role };
    request.pilotSession = { tokenHash, user };
    return true;
  }
}
