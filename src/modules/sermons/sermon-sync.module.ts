import { Module } from '@nestjs/common';
import { SermonSyncService } from './sermon-sync.service';
import { YoutubeProvider } from './youtube.provider';

/** The sync itself, without HTTP. Used by the worker job and `npm run sermons:sync`. */
@Module({
  providers: [YoutubeProvider, SermonSyncService],
  exports: [SermonSyncService],
})
export class SermonSyncModule {}
