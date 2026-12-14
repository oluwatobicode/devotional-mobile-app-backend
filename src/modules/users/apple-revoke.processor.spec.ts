import { Logger } from '@nestjs/common';
import { UnrecoverableError, type Job } from 'bullmq';
import { createKeyring } from '../../common/crypto/master-key';
import { CryptoService } from '../../common/crypto/crypto.service';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  AppleApiError,
  type AppleAuthService,
} from '../auth/apple-auth.service';
import { AppleRevokeProcessor } from './apple-revoke.processor';
import {
  APPLE_REVOKE_JOB_CONTEXT,
  type AppleRevokeJobData,
} from './apple-revoke.queue';

const TOKEN = 'r.apple-refresh-token-secret';

function setup() {
  const crypto = new CryptoService(
    {} as PrismaService,
    createKeyring({ 1: Buffer.alloc(32, 5) }, 1),
  );
  const revokeRefreshToken = jest.fn<Promise<void>, [string]>(() =>
    Promise.resolve(),
  );
  const processor = new AppleRevokeProcessor(
    { revokeRefreshToken } as unknown as AppleAuthService,
    crypto,
  );
  const job = (token = crypto.sealDetached(TOKEN, APPLE_REVOKE_JOB_CONTEXT)) =>
    ({
      id: 'job-1',
      data: { userId: 'u-gone', token },
    }) as unknown as Job<AppleRevokeJobData>;
  return { crypto, processor, revokeRefreshToken, job };
}

describe('AppleRevokeProcessor', () => {
  const logged: unknown[] = [];

  beforeEach(() => {
    logged.length = 0;
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logged.push(...args);
        });
    }
  });
  afterEach(() => {
    jest.restoreAllMocks();
    // Whatever happened, the token was never logged.
    expect(JSON.stringify(logged.map(String))).not.toContain(TOKEN);
  });

  it('opens the sealed token and revokes it', async () => {
    const { processor, revokeRefreshToken, job } = setup();
    await processor.process(job());
    expect(revokeRefreshToken).toHaveBeenCalledWith(TOKEN);
  });

  it('a seal that can’t be opened fails for good, without asking Apple', async () => {
    const { crypto, processor, revokeRefreshToken, job } = setup();
    const sealed = crypto.sealDetached(TOKEN, APPLE_REVOKE_JOB_CONTEXT);
    const tampered = Buffer.from(sealed.value, 'base64');
    tampered[tampered.length - 1] ^= 1;
    for (const token of [
      { ...sealed, value: tampered.toString('base64') },
      { ...sealed, key: '' },
      crypto.sealDetached(TOKEN, 'job.other'),
    ]) {
      await expect(processor.process(job(token))).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
    }
    expect(revokeRefreshToken).not.toHaveBeenCalled();
  });

  it.each(['invalid_grant', 'invalid_client'])(
    'Apple 400 %s fails for good',
    async (code) => {
      const { processor, revokeRefreshToken, job } = setup();
      revokeRefreshToken.mockRejectedValueOnce(
        new AppleApiError(`Apple /auth/revoke failed (400 ${code})`, 400, code),
      );
      await expect(processor.process(job())).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
    },
  );

  it.each([
    ['Apple 503', new AppleApiError('Apple /auth/revoke failed (503)', 503)],
    ['Apple 500', new AppleApiError('Apple /auth/revoke failed (500)', 500)],
    ['a network error', new AppleApiError('Apple /auth/revoke failed')],
    [
      'Apple 400 for another reason',
      new AppleApiError(
        'Apple /auth/revoke failed (400)',
        400,
        'invalid_request',
      ),
    ],
  ])('%s is retried (a plain error)', async (_label, error) => {
    const { processor, revokeRefreshToken, job } = setup();
    revokeRefreshToken.mockRejectedValueOnce(error);
    const thrown = await processor.process(job()).catch((e: unknown) => e);
    expect(thrown).toBe(error);
    expect(thrown).not.toBeInstanceOf(UnrecoverableError);
  });
});
