import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { MAIL_QUEUE } from './mail.queue';
import { createMailTransport, MailService } from './mail.service';
import { MAIL_TRANSPORT } from './mail.transport';

/**
 * Import this to send email (`MailService.send`). Registers the `mail`
 * queue only; jobs are processed by the worker (MailWorkerModule).
 */
@Module({
  imports: [BullModule.registerQueue({ name: MAIL_QUEUE })],
  providers: [
    MailService,
    { provide: MAIL_TRANSPORT, useFactory: () => createMailTransport() },
  ],
  exports: [MailService, MAIL_TRANSPORT],
})
export class MailModule {}
