import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ReadingStatus } from './readingHistory.constants';
import {
  READING_LANGS,
  READING_VOICES,
  ReadingLang,
  ReadingVoice,
} from './readingHistory.pipeline';

export const READING_VISIBILITY = ['PUBLIC', 'PRIVATE'] as const;
export type ReadingVisibilityType = (typeof READING_VISIBILITY)[number];

export class CreateReadingHistoryRequest {
  @ApiProperty({ type: 'string', format: 'binary' })
  file: any;

  @ApiPropertyOptional({ enum: READING_VOICES, default: 'female' })
  @IsOptional()
  @IsIn([...READING_VOICES])
  voice?: ReadingVoice;

  @ApiPropertyOptional({ enum: READING_LANGS, default: 'id' })
  @IsOptional()
  @IsIn([...READING_LANGS])
  lang?: ReadingLang;

  @ApiPropertyOptional({ maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string;

  @ApiPropertyOptional({ maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  collectionName?: string;

  @ApiPropertyOptional({ enum: READING_VISIBILITY, default: 'PRIVATE' })
  @IsOptional()
  @IsIn([...READING_VISIBILITY])
  visibility?: ReadingVisibilityType;
}

export class UpdateReadingHistoryRequest {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  collectionName?: string;

  @ApiPropertyOptional({ enum: READING_VISIBILITY })
  @IsOptional()
  @IsIn([...READING_VISIBILITY])
  visibility?: ReadingVisibilityType;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  remark?: string;
}

export class MergeReadingHistoriesRequest {
  @ApiProperty({
    type: [String],
    description: 'Ordered list of historyIds to unite into one multi-page record',
  })
  @IsArray()
  @ArrayMinSize(2)
  @IsUUID('all', { each: true })
  declare historyIds: string[];

  @ApiProperty({ example: 'Buku Ekonomi Makro - Gabungan Bab 1-3' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(255)
  @Transform(({ value }) => value?.trim())
  declare targetName: string;

  @ApiPropertyOptional({ example: 'Koleksi Semester Ganjil' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  @Transform(({ value }) => value?.trim())
  declare collectionName?: string;

  @ApiPropertyOptional({ enum: READING_VISIBILITY, default: 'PRIVATE' })
  @IsOptional()
  @IsIn([...READING_VISIBILITY])
  declare visibility?: ReadingVisibilityType;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  declare deleteOriginals?: boolean;
}

export class FindOneReadingHistoryRequest {
  @ApiProperty()
  @IsUUID()
  declare historyId: string;
}

export class FindAllReadingHistoryRequest {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  collectionName?: string;

  @ApiPropertyOptional({ enum: ['active', 'archive'], default: 'active' })
  @IsOptional()
  @IsIn(['active', 'archive'])
  status?: 'active' | 'archive' = 'active';

  @ApiPropertyOptional({ enum: Object.values(ReadingStatus) })
  @IsOptional()
  @IsIn(Object.values(ReadingStatus))
  readingStatus?: string;

  @ApiPropertyOptional({ enum: READING_VISIBILITY })
  @IsOptional()
  @IsIn([...READING_VISIBILITY])
  visibility?: ReadingVisibilityType;

  @ApiPropertyOptional({ enum: ['device', 'web'] })
  @IsOptional()
  @IsIn(['device', 'web'])
  source?: 'device' | 'web';

  @ApiPropertyOptional({ default: 10 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 10;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number = 0;
}

export class DeleteReadingHistoryRequest {
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  isForceDelete?: boolean;
}

export interface ReadingHistoryPage {
  pageNumber: number;
  text: string;
  lines?: number;
  avgConfidence?: number;
  audioKey?: string | null;
  audioUrl?: string | null;
  sourceFileKey?: string | null;
  sourcePageNumber?: number;
  imageUrl?: string | null;
}
