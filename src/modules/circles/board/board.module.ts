import { Module } from '@nestjs/common';
import { BOARD_CLOCK, systemBoardClock } from './board.clock';
import { BoardService } from './board.service';

/**
 * Circle boards (block 4.6). Needs only Prisma and Redis (both global), so circles, sync
 * (to clear boards after a push) and the jobs (4.9) can all import it without a cycle.
 */
@Module({
  providers: [
    BoardService,
    { provide: BOARD_CLOCK, useValue: systemBoardClock },
  ],
  exports: [BoardService, BOARD_CLOCK],
})
export class BoardModule {}
