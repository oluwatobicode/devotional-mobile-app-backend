import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { TOPIC_IDS, type TopicId } from '../../../types/sermon.types';

/**
 * Swagger shapes for the sermon endpoints (documentation only; the real
 * types are in src/types/sermon.types.ts). These routes take no input, so
 * there is no Zod schema here.
 */
export class SermonDto {
  @ApiProperty({ example: 'a-4A2-g0uk8', description: 'YouTube video id' })
  id!: string;

  @ApiProperty({ example: 'The Sure Mercies of David' })
  title!: string;

  @ApiProperty({ example: 2676, description: 'Length in seconds' })
  duration!: number;

  @ApiPropertyOptional({ example: 'Apostle Emmanuel Iren' })
  preacher?: string;

  @ApiPropertyOptional({
    example: 'WOFBEC 2026',
    description: 'Only set for series of 2 or more sermons',
  })
  series?: string;

  @ApiPropertyOptional({ example: 1 })
  part?: number;

  @ApiPropertyOptional({ enum: TOPIC_IDS, example: 'faith' })
  topic?: TopicId;

  @ApiProperty({ example: '2026-11-30T18:00:00.000Z' })
  publishedAt!: string;
}

export class SermonListDto {
  @ApiProperty({ example: 'PLgoPFqS4_psq0du-ff2pxvCn7Of8rjSJu' })
  playlistId!: string;

  @ApiProperty({ type: [SermonDto], description: 'Newest first' })
  sermons!: SermonDto[];
}

export class SermonListResponseDto {
  @ApiProperty({ type: SermonListDto })
  data!: SermonListDto;
}

export class SermonResponseDto {
  @ApiProperty({ type: SermonDto })
  data!: SermonDto;
}
