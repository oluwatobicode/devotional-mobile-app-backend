import { Module } from '@nestjs/common';
import { BoardModule } from '../circles/board/board.module';
import { SYNC_CLOCK, systemClock } from './sync.clock';
import { SyncController } from './sync.controller';
import { SyncService } from './sync.service';

/** Sync push and pull (block 3.4a; private types in 3.4b). backend.md section 3. */
@Module({
  imports: [BoardModule],
  controllers: [SyncController],
  providers: [SyncService, { provide: SYNC_CLOCK, useValue: systemClock }],
  exports: [SyncService],
})
export class SyncModule {}
