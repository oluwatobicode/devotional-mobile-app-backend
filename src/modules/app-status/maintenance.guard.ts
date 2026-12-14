import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ERROR } from '../../common/constants/messages.config';
import { ALLOW_DURING_MAINTENANCE_KEY } from '../../common/decorators/allow-during-maintenance.decorator';
import { AppException } from '../../common/errors/app.exception';
import { AppStatusService } from './app-status.service';

/**
 * Global guard: while `maintenance` is on, every route returns
 * `503 { error: { code: "MAINTENANCE", message } }`, except routes marked
 * `@AllowDuringMaintenance()`.
 *
 * Reads the same cached value as GET /app-status (no database hit per
 * request) and fails open: if the status can't be read, nothing is blocked.
 */
@Injectable()
export class MaintenanceGuard implements CanActivate {
  private readonly logger = new Logger(MaintenanceGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly appStatus: AppStatusService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const allowed = this.reflector.getAllAndOverride<boolean | undefined>(
      ALLOW_DURING_MAINTENANCE_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (allowed) return true;

    let maintenance: boolean;
    let message: string | null;
    try {
      ({ maintenance, message } = await this.appStatus.getSetting());
    } catch (err) {
      this.logger.warn(
        `Could not read app status, letting the request through: ${String(err)}`,
      );
      return true;
    }

    if (!maintenance) return true;
    throw new AppException(HttpStatus.SERVICE_UNAVAILABLE, {
      code: ERROR.MAINTENANCE.code,
      message: message ?? ERROR.MAINTENANCE.message,
    });
  }
}
