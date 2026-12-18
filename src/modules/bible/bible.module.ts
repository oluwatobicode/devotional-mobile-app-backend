import { Module } from '@nestjs/common';
import { BibleCache } from './bible.cache';
import { BibleController } from './bible.controller';
import { BibleService } from './bible.service';
import { YouVersionProvider } from './youversion.provider';

@Module({
  controllers: [BibleController],
  providers: [YouVersionProvider, BibleCache, BibleService],
  exports: [BibleService],
})
export class BibleModule {}
