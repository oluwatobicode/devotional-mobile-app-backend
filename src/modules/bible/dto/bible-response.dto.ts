import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

// swagger shapes only; real types are in bible.types.ts
export class BibleTranslationDto {
  @ApiProperty({ example: 111, description: 'YouVersion Bible id' })
  id!: number;

  @ApiProperty({ example: 'NIV' })
  abbreviation!: string;

  @ApiProperty({ example: 'New International Version' })
  name!: string;

  @ApiProperty({ example: 'en' })
  language!: string;

  @ApiProperty({
    example:
      'The Holy Bible, New International Version® NIV®\nCopyright © 1973, 1978, 1984, 2011 by Biblica, Inc.®\nUsed by Permission of Biblica, Inc.® All rights reserved worldwide.',
    description: 'Show this with the text, as the licence requires',
  })
  copyright!: string;
}

export class BibleTranslationListResponseDto {
  @ApiProperty({ type: [BibleTranslationDto] })
  data!: BibleTranslationDto[];
}

export class BibleVerseDto {
  @ApiProperty({ example: 16 })
  number!: number;

  @ApiPropertyOptional({
    example: 18,
    description: 'Only when the translation joins verses (17-18)',
  })
  endNumber?: number;

  @ApiProperty({
    example:
      'For God so loved the world that He gave His one and only Son, that everyone who believes in Him shall not perish but have eternal life.',
  })
  text!: string;
}

export class BibleChapterTranslationDto {
  @ApiProperty({ example: 3034 })
  id!: number;

  @ApiProperty({ example: 'BSB' })
  abbreviation!: string;

  @ApiProperty({ example: 'Berean Standard Bible' })
  name!: string;
}

export class BibleChapterDto {
  @ApiProperty({ type: BibleChapterTranslationDto })
  translation!: BibleChapterTranslationDto;

  @ApiProperty({ example: 'JHN' })
  book!: string;

  @ApiProperty({ example: 3 })
  chapter!: number;

  @ApiProperty({ example: 'John 3' })
  reference!: string;

  @ApiProperty({ type: [BibleVerseDto] })
  verses!: BibleVerseDto[];

  @ApiProperty({ example: 'Public Domain' })
  copyright!: string;
}

export class BibleChapterResponseDto {
  @ApiProperty({ type: BibleChapterDto })
  data!: BibleChapterDto;
}
