import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { AppRequest } from '../types/request.types';
import { ipBucket } from '../utils/ip-bucket';

// rate limit per user when signed in, else per ip (an ipv6 /64 counts as one)
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  protected getTracker(req: Record<string, unknown>): Promise<string> {
    const { auth, ip } = req as unknown as AppRequest;
    return Promise.resolve(auth ? `user:${auth.userId}` : `ip:${ipBucket(ip)}`);
  }
}
