import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { SERMON_SYNC_QUEUE } from '../../jobs/sermon-sync.queue';
import { SermonsController } from './sermons.controller';
import { SermonsService } from './sermons.service';

@Module({
  imports: [BullModule.registerQueue({ name: SERMON_SYNC_QUEUE })],
  controllers: [SermonsController],
  providers: [SermonsService],
  exports: [SermonsService],
})
export class SermonsModule {}
