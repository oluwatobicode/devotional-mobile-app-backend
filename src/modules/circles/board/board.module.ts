import { Module } from '@nestjs/common';
import { BOARD_CLOCK, systemBoardClock } from './board.clock';
import { BoardService } from './board.service';

// circle boards; only needs prisma and redis, so it imports without a cycle
@Module({
  providers: [
    BoardService,
    { provide: BOARD_CLOCK, useValue: systemBoardClock },
  ],
  exports: [BoardService, BOARD_CLOCK],
})
export class BoardModule {}
