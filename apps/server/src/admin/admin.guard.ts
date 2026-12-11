import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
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
  constructor(@Optional() @Inject(ADMIN_OPTIONS) private readonly options?: AdminOptions) {}

  canActivate(context: ExecutionContext): boolean {
    void context;
    void this.options;
    throw new Error('not implemented');
  }
}
