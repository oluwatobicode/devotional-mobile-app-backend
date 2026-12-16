import { Module } from '@nestjs/common';
import { ExpoPushProvider, PushProvider } from './expo-push.provider';
import { PushSenderService } from './push-sender.service';

// push sender and expo provider
@Module({
  providers: [
    PushSenderService,
    { provide: PushProvider, useClass: ExpoPushProvider },
  ],
  exports: [PushSenderService],
})
export class PushSenderModule {}
