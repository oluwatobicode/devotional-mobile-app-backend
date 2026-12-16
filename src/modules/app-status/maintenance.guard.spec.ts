import { ExecutionContext, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppException } from '../../common/errors/app.exception';
import type { AppStatusService } from './app-status.service';
import { MaintenanceGuard } from './maintenance.guard';

function guardWith(
  getSetting: () => Promise<unknown>,
  allowed = false,
  routePath = '/v1/sermons',
) {
  const reflector = {
    getAllAndOverride: () => allowed,
  } as unknown as Reflector;
  const appStatus = { getSetting: jest.fn(getSetting) };
  const guard = new MaintenanceGuard(
    reflector,
    appStatus as unknown as AppStatusService,
  );
  const context = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({
      getRequest: () => ({ route: { path: routePath }, path: routePath }),
    }),
  } as unknown as ExecutionContext;
  return { guard, context, appStatus };
}

describe('MaintenanceGuard', () => {
  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
  );
  afterEach(() => jest.restoreAllMocks());

  it('lets requests through when maintenance is off', async () => {
    const { guard, context } = guardWith(() =>
      Promise.resolve({ maintenance: false, message: null }),
    );
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  it('lets the staff panel through, so staff can turn maintenance off', async () => {
    const { guard, context, appStatus } = guardWith(
      () => Promise.resolve({ maintenance: true, message: null }),
      false,
      '/v1/admin/settings/app_status',
    );
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(appStatus.getSetting).not.toHaveBeenCalled();
  });

  it('blocks with 503 MAINTENANCE and the stored message', async () => {
    const { guard, context } = guardWith(() =>
      Promise.resolve({ maintenance: true, message: 'Back at 2 AM.' }),
    );
    const err = await guard.canActivate(context).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppException);
    expect((err as AppException).getStatus()).toBe(503);
    expect((err as AppException).error).toEqual({
      code: 'MAINTENANCE',
      message: 'Back at 2 AM.',
    });
  });

  it('skips routes marked @AllowDuringMaintenance() without reading the status', async () => {
    const { guard, context, appStatus } = guardWith(
      () => Promise.resolve({ maintenance: true, message: null }),
      true,
    );
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(appStatus.getSetting).not.toHaveBeenCalled();
  });

  it('fails open when the status cannot be read', async () => {
    const { guard, context } = guardWith(() => Promise.reject(new Error('x')));
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });
});
