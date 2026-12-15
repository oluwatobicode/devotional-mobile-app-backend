import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import type { ChallengeTemplate } from '../../types/challenge.types';
import { CHALLENGE_SELECT, toChallenge } from './challenge.mapper';

@Injectable()
export class ChallengesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Every challenge, in the app's order. */
  async list(): Promise<ChallengeTemplate[]> {
    const rows = await this.prisma.challenge.findMany({
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      select: CHALLENGE_SELECT,
    });
    return rows.map(toChallenge);
  }
}
