import { Module } from '@nestjs/common';
import { ExpoPushProvider, PushProvider } from './expo-push.provider';
import { PushSenderService } from './push-sender.service';

/**
 * The push sender and Expo (block 4.3). Imported by the worker's push job; tests override
 * `PushProvider` with a fake.
 */
@Module({
  providers: [
    PushSenderService,
    { provide: PushProvider, useClass: ExpoPushProvider },
  ],
  exports: [PushSenderService],
})
export class PushSenderModule {}
