import {
  Controller,
  Get,
  Logger,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ADMIN_API_PREFIX, type AdminSnapshot } from '@frequency/contracts';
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
  // A failure from AdminService.snapshot (Redis side) is caught here, logged as
  // one warning line and rethrown as ServiceUnavailableException (503).
  // Mongo failures never reach here (history { ok: false } inside a 200).
  @Get('snapshot')
  async snapshot(@Query('historyLimit') historyLimit?: unknown): Promise<AdminSnapshot> {
    try {
      return await this.admin.snapshot(clampHistoryLimit(historyLimit));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`admin snapshot unavailable: ${message.split('\n', 1)[0]}`);
      throw new ServiceUnavailableException();
    }
  }
}
