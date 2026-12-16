import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { AppRequest } from '../types/request.types';

// rate limit per user when signed in, else per ip
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  protected getTracker(req: Record<string, unknown>): Promise<string> {
    const { auth, ip } = req as unknown as AppRequest;
    return Promise.resolve(auth ? `user:${auth.userId}` : `ip:${ip ?? ''}`);
  }
}
