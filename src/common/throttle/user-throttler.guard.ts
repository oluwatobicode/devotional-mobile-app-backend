import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { AppRequest } from '../types/request.types';

/**
 * The rate limiter, counting signed-in requests per user (many phones share
 * one IP on church Wi-Fi or carrier NAT) and everything else per IP.
 * Runs after SessionGuard, which sets `req.auth`.
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  protected getTracker(req: Record<string, unknown>): Promise<string> {
    const { auth, ip } = req as unknown as AppRequest;
    return Promise.resolve(auth ? `user:${auth.userId}` : `ip:${ip ?? ''}`);
  }
}
