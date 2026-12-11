import {
  Controller,
  Get,
  InternalServerErrorException,
  Logger,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ADMIN_API_PREFIX, type AdminSnapshot } from '@frequency/contracts';
import { isRedisUnavailableError } from '../infra/redis';
import { clampHistoryLimit } from './admin.domain';
import { AdminTokenGuard } from './admin.guard';
import { AdminService } from './admin.service';

// GET /api/admin/snapshot?historyLimit=N (contracts admin.ts). Nest routes have
// no leading slash, hence the slice.
@Controller(ADMIN_API_PREFIX.slice(1))
@UseGuards(AdminTokenGuard)
export class AdminController {
  private readonly logger = new Logger(AdminController.name);

  constructor(private readonly admin: AdminService) {}

  // historyLimit is clamped with admin.domain clampHistoryLimit.
  // Failures from AdminService.snapshot:
  // - Redis unreachable or too slow (infra/redis isRedisUnavailableError): an
  //   outage, expected while it lasts -> one warning line, 503.
  // - anything else (a Redis error reply, a bug): -> error log with the stack,
  //   500.
  // Neither response body carries the internal message (Nest's default
  // { statusCode, message } bodies). Mongo failures never reach here (history
  // { ok: false } inside a 200).
  @Get('snapshot')
  async snapshot(@Query('historyLimit') historyLimit?: unknown): Promise<AdminSnapshot> {
    try {
      return await this.admin.snapshot(clampHistoryLimit(historyLimit));
    } catch (err) {
      if (isRedisUnavailableError(err)) {
        this.logger.warn(`admin snapshot unavailable: ${firstLine(err)}`);
        throw new ServiceUnavailableException();
      }
      this.logger.error(
        `admin snapshot failed: ${firstLine(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
      throw new InternalServerErrorException();
    }
  }
}

function firstLine(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.split('\n', 1)[0];
}
