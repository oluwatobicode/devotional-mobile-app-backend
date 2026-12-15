import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { REJECTION } from '../appliers/applier';

/**
 * Swagger shapes for sync (documentation only). Validation is the Zod schemas in
 * sync.dto.ts and, per change type, in ../appliers/*.applier.ts.
 */
const CHANGE_TYPES = [
  'preferences',
  'dayTrack',
  'graceDay',
  'milestone',
  'chapterRead',
  'biblePosition',
  'highlight',
  'bookmark',
  'sermonProgress',
  'planProgress',
  'inboxItem',
  'prayerPoint',
  'prayerSession',
  'sermonNote',
];

class SyncChangeDto {
  @ApiProperty({ enum: CHANGE_TYPES, example: 'dayTrack' })
  type!: string;

  @ApiProperty({
    enum: ['upsert', 'delete'],
    description:
      '"delete" only for highlight, bookmark, prayerPoint, sermonNote and planProgress (leaving a plan)',
  })
  op!: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    example: { localDate: '2026-12-13', track: 'prayer' },
    description:
      'The row, in the app’s shape. See the applier for each type in src/modules/sync/appliers. Text in prayerPoint, prayerSession and sermonNote is sent plain over HTTPS and stored encrypted.',
  })
  data!: Record<string, unknown>;
}

export class PushBodyDto {
  @ApiProperty({ type: [SyncChangeDto], maxItems: 500 })
  changes!: SyncChangeDto[];
}

class SyncRejectionDto {
  @ApiProperty({ example: 0 })
  index!: number;
  @ApiProperty({ example: 'dayTrack', nullable: true })
  type!: string | null;
  @ApiProperty({ example: '2026-12-01:prayer', nullable: true })
  id!: string | null;
  @ApiProperty({
    example: 'DATE_TOO_OLD',
    enum: Object.keys(REJECTION),
  })
  reason!: string;
  @ApiProperty({ example: 'That day is too far back to change now.' })
  message!: string;
}

class StreakDto {
  @ApiProperty({ example: '2026-12-13' })
  today!: string;
  @ApiProperty({ example: 12 })
  current!: number;
  @ApiProperty({ example: true })
  todayFull!: boolean;
  @ApiProperty({ example: 1 })
  graceDaysLeft!: number;
}

class PushResultDto {
  @ApiProperty({ example: 3 })
  applied!: number;
  @ApiProperty({ type: [SyncRejectionDto] })
  rejected!: SyncRejectionDto[];
  @ApiProperty({ example: '18342' })
  rev!: string;
  @ApiProperty({ type: StreakDto })
  streak!: StreakDto;
}

export class PushResponseDto {
  @ApiProperty({ type: PushResultDto })
  data!: PushResultDto;
}

class PullChangeDto extends SyncChangeDto {
  @ApiProperty({ example: '18200' })
  rev!: string;
}

class PullResultDto {
  @ApiProperty({ type: [PullChangeDto] })
  changes!: PullChangeDto[];
  @ApiProperty({ example: '18342', description: 'Send as since next time' })
  rev!: string;
  @ApiProperty({ example: false })
  hasMore!: boolean;
  @ApiPropertyOptional({
    example: true,
    description:
      'Only when true: rows this phone had not pulled yet were purged (deletes over 90 days old). Throw away the cursor and pull again from since=0 (later pages with full=1), then drop local synced rows the full pull did not return (except unsent local changes). Comes with no changes, rev "0" and hasMore true.',
  })
  resync?: boolean;
}

export class PullResponseDto {
  @ApiProperty({ type: PullResultDto })
  data!: PullResultDto;
}

export class PullQueryDocs {
  @ApiPropertyOptional({ example: '18200', default: '0' })
  since?: string;
  @ApiPropertyOptional({ example: 1000, default: 1000, maximum: 1000 })
  limit?: number;
  @ApiPropertyOptional({
    example: '1',
    description:
      'Send `1` on every page after the first of a pull that started at since=0 (fresh install or resync): never answered with resync.',
  })
  full?: string;
}
