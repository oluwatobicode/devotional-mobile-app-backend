import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import type { ReadingPlan } from '../../types/plan.types';
import { PLAN_SELECT, toReadingPlan } from './plan.mapper';

@Injectable()
export class PlansService {
  constructor(private readonly prisma: PrismaService) {}

  // The plans the app shows, in its order. Hidden plans are left out.
  async list(): Promise<ReadingPlan[]> {
    const rows = await this.prisma.readingPlan.findMany({
      where: { hidden: false },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      select: PLAN_SELECT,
    });
    return rows.map(toReadingPlan);
  }

  // plans the user is on, hidden ones included
  async mine(userId: string): Promise<ReadingPlan[]> {
    const rows = await this.prisma.readingPlan.findMany({
      where: { progress: { some: { userId, deletedAt: null } } },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      select: PLAN_SELECT,
    });
    return rows.map(toReadingPlan);
  }
}
