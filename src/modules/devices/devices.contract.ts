import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { BaseFindAllRequest } from '../common/base.contract';

export const DEVICE_STATUS = ['CONNECTED', 'DISCONNECTED'] as const;
export type DeviceStatusType = (typeof DEVICE_STATUS)[number];

export const SESSION_MODES = ['NEW', 'CONTINUE', 'NONE'] as const;
export type SessionModeType = (typeof SESSION_MODES)[number];

export const SESSION_VISIBILITY = ['PUBLIC', 'PRIVATE'] as const;
export type SessionVisibilityType = (typeof SESSION_VISIBILITY)[number];

export class FindAllDeviceRequest extends BaseFindAllRequest {
  @ApiPropertyOptional({ enum: DEVICE_STATUS })
  @IsOptional()
  @IsEnum(DEVICE_STATUS)
  declare connectionStatus?: DeviceStatusType;
}

export class FindOneDeviceRequest {
  @ApiProperty()
  @IsNotEmpty()
  @IsUUID()
  declare deviceId: string;
}

export class CreateDeviceRequest {
  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }) => value?.trim())
  declare serialNumber: string;
}

export class PairDeviceRequest {
  @ApiProperty({ example: 'SR-RPI4-001' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }) => value?.trim())
  declare serialNumber: string;
}

export class StartDeviceSessionRequest {
  @ApiProperty({ example: 'SR-RPI4-001' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }) => value?.trim())
  declare serialNumber: string;

  @ApiProperty({ enum: SESSION_MODES, example: 'NEW' })
  @IsNotEmpty()
  @IsIn(SESSION_MODES)
  declare sessionMode: SessionModeType;

  @ApiPropertyOptional({ example: 'Bab 1 - Pengantar Ekonomi' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  @Transform(({ value }) => value?.trim())
  declare sessionTitle?: string;

  @ApiPropertyOptional({ description: 'Required when sessionMode = CONTINUE' })
  @IsOptional()
  @IsUUID()
  declare readingHistoryId?: string;

  @ApiPropertyOptional({ enum: ['id', 'en'], default: 'id' })
  @IsOptional()
  @IsIn(['id', 'en'])
  declare language?: 'id' | 'en';

  @ApiPropertyOptional({ example: 1.0 })
  @IsOptional()
  @IsNumber()
  @Min(0.5)
  @Max(2.0)
  declare speed?: number;

  @ApiPropertyOptional({ example: 80 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  declare volume?: number;

  @ApiPropertyOptional({ enum: SESSION_VISIBILITY, default: 'PRIVATE' })
  @IsOptional()
  @IsIn(SESSION_VISIBILITY)
  declare visibility?: SessionVisibilityType;
}

export class UpdateDeviceRequest {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  @Transform(({ value }) => value?.trim())
  declare serialNumber?: string;

  @ApiPropertyOptional({ enum: DEVICE_STATUS })
  @IsOptional()
  @IsEnum(DEVICE_STATUS)
  declare status?: DeviceStatusType;
}

export class DeleteDeviceRequest {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(({ value }) =>
    value === undefined ? undefined : value === 'true' || value === true,
  )
  @IsBoolean()
  declare isForceDelete?: boolean;
}
