import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ADMIN_TOKEN_HEADER } from '@frequency/contracts';
import type { IncomingMessage } from 'node:http';
import { isTokenValid } from './admin.domain';
import { ADMIN_OPTIONS, type AdminOptions } from './admin.options';

// Protects every admin route with the x-admin-token header
// (ADMIN_TOKEN_HEADER) checked by admin.domain isTokenValid:
// - disabled (ADMIN_TOKEN missing or '') -> NotFoundException (404): the admin
//   API does not exist unless it is configured (safe by default).
// - invalid -> UnauthorizedException (401). The response body and the logs
//   never contain the given or the expected token.
// - ok -> true.
// The expected token is read once at construction (AdminOptions.token, else
// process.env.ADMIN_TOKEN). The server does not load .env by itself; run
// ADMIN_TOKEN=dev-admin pnpm dev in development.
@Injectable()
export class AdminTokenGuard implements CanActivate {
  private readonly expected: string | undefined;

  constructor(@Optional() @Inject(ADMIN_OPTIONS) options?: AdminOptions) {
    this.expected = options?.token ?? process.env.ADMIN_TOKEN;
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<IncomingMessage>();
    // Node lowercases header names; a repeated header (array) is rejected.
    const header = request.headers[ADMIN_TOKEN_HEADER];
    const given = typeof header === 'string' ? header : undefined;
    switch (isTokenValid(this.expected, given)) {
      case 'disabled':
        throw new NotFoundException();
      case 'invalid':
        throw new UnauthorizedException();
      case 'ok':
        return true;
    }
  }
}
