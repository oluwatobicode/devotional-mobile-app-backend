import { Module } from '@nestjs/common';
import { NotificationsService } from '../notifications/notifications.service';
import { WordOfTheDayController } from './word-of-the-day.controller';
import {
  systemWordClock,
  WORD_CLOCK,
  WordOfTheDayService,
} from './word-of-the-day.service';
import { WordMorningService } from './word-morning.service';

// api side: GET and feedback
@Module({
  controllers: [WordOfTheDayController],
  providers: [
    WordOfTheDayService,
    { provide: WORD_CLOCK, useValue: systemWordClock },
  ],
  exports: [WordOfTheDayService],
})
export class WordOfTheDayModule {}

// worker side: the hourly job; provides NotificationsService to avoid the inbox controller
@Module({
  providers: [
    WordOfTheDayService,
    WordMorningService,
    NotificationsService,
    { provide: WORD_CLOCK, useValue: systemWordClock },
  ],
  exports: [WordMorningService, WordOfTheDayService],
})
export class WordMorningModule {}
