import { Injectable } from '@nestjs/common';
import type { CircleWall } from '../../types/circle.types';
import { RequestsService } from './requests/requests.service';
import { CIRCLE_WALL_PREVIEW } from './shared-text';
import { TestimoniesService } from './testimonies/testimonies.service';

/**
 * The testimonies and requests one circle's response carries (block 4.8): the newest 20 of
 * each, the cursors for the paginated lists, and how many testimonies are on the wall. Only
 * for a member looking at one circle (`CirclesService.get`); never in the circle list or an
 * invite look-up.
 */
@Injectable()
export class CircleWallService {
  constructor(
    private readonly testimonies: TestimoniesService,
    private readonly requests: RequestsService,
  ) {}

  async forCircle(circleId: string, viewerId: string): Promise<CircleWall> {
    const first = { limit: CIRCLE_WALL_PREVIEW };
    const [testimonies, requests, testimonyCount] = await Promise.all([
      this.testimonies.page(circleId, viewerId, first),
      this.requests.page(circleId, viewerId, first),
      this.testimonies.count(circleId),
    ]);
    return {
      testimonies: testimonies.items,
      requests: requests.items,
      testimonyCount,
      testimoniesNextCursor: testimonies.nextCursor,
      requestsNextCursor: requests.nextCursor,
    };
  }
}
