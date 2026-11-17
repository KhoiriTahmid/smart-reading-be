import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { ReadingHistoriesService } from './readingHistory.service';
import { DevicesService } from '../devices/devices.service';
import {
  CreateReadingHistoryRequest,
  DeleteReadingHistoryRequest,
  FindAllReadingHistoryRequest,
  FindOneReadingHistoryRequest,
  MergeReadingHistoriesRequest,
  UpdateReadingHistoryRequest,
} from './readingHistory.contract';
import {
  ALLOWED_IMAGE_TYPES,
  MAX_IMAGE_SIZE,
} from './readingHistory.constants';
import { Permissions } from 'src/decorators/permission.decorator';
import { PermissionGuard } from 'src/guards/permission.guard';
import { Logger } from 'nestjs-pino';

@ApiTags('reading-histories')
@ApiBearerAuth()
@Controller('reading-histories')
export class ReadingHistoriesController {
  constructor(
    private readonly service: ReadingHistoriesService,
    private readonly devicesService: DevicesService,
    private readonly logger: Logger,
  ) {}

  @Get()
  @Permissions([
    'READING_HISTORY.LIST',
    'READING_HISTORY.DETAIL',
    'READING_HISTORY.CREATE',
    'READING_HISTORY.UPDATE',
    'READING_HISTORY.DELETE',
  ])
  @UseGuards(AuthGuard('jwt'), PermissionGuard)
  async findAll(@Query() query: FindAllReadingHistoryRequest, @Req() req: any) {
    return await this.service.findAll(query, req.user);
  }

  /**
   * Poll reading job status from Raspberry Pi using Serial Number & API Key headers
   */
  @Get('device/:historyId')
  async getDeviceJobStatus(
    @Param() params: FindOneReadingHistoryRequest,
    @Headers('x-device-serial') serial: string,
    @Headers('x-device-key') apiKey: string,
  ) {
    const device = await this.devicesService.validateDeviceCredentials(
      serial,
      apiKey,
    );
    if (!device) {
      throw new UnauthorizedException('Invalid device credentials');
    }
    return await this.service.getDeviceJobStatus(params.historyId);
  }

  /**
   * Upload captured 2-page PDF / image from Raspberry Pi using Serial Number & API Key headers
   */
  @Post('device')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_IMAGE_SIZE, files: 1 },
      fileFilter: (_req, file, cb) => {
        if (!ALLOWED_IMAGE_TYPES[file.mimetype]) {
          return cb(
            new BadRequestException('Only PNG, JPG, or PDF files are allowed'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async createFromDevice(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: CreateReadingHistoryRequest,
    @Headers('x-device-serial') serial: string,
    @Headers('x-device-key') apiKey: string,
  ) {
    const device = await this.devicesService.validateDeviceCredentials(
      serial,
      apiKey,
    );
    if (!device) {
      throw new UnauthorizedException('Invalid device credentials');
    }

    return await this.service.createFromDevice(file, {
      name: body.name,
      voice: body.voice,
      lang: body.lang,
      device,
    });
  }

  @Post('merge')
  @Permissions([
    'READING_HISTORY.CREATE',
    'READING_HISTORY.UPDATE',
    'READING_HISTORY.LIST',
  ])
  @UseGuards(AuthGuard('jwt'), PermissionGuard)
  async merge(
    @Body() body: MergeReadingHistoriesRequest,
    @Req() req: any,
  ) {
    return await this.service.mergeHistories({
      ...body,
      createdByUserId: req.user.userId,
      metaUser: req.user,
    });
  }

  @Get(':historyId')
  @Permissions([
    'READING_HISTORY.DETAIL',
    'READING_HISTORY.LIST',
    'READING_HISTORY.CREATE',
    'OCR.CREATE',
    'OCR.DETAIL',
    'OCR.LIST',
    'TTS.CREATE',
    'TTS.DETAIL',
    'TTS.LIST',
  ])
  @UseGuards(AuthGuard('jwt'), PermissionGuard)
  async findOne(@Param() params: FindOneReadingHistoryRequest, @Req() req: any) {
    return await this.service.findOne(params, req.user);
  }

  @Post()
  @Permissions([
    'READING_HISTORY.CREATE',
    'OCR.CREATE',
    'OCR.LIST',
    'TTS.CREATE',
    'TTS.LIST',
  ])
  @UseGuards(AuthGuard('jwt'), PermissionGuard)
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: CreateReadingHistoryRequest })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_IMAGE_SIZE, files: 1 },
      fileFilter: (_req, file, cb) => {
        if (!ALLOWED_IMAGE_TYPES[file.mimetype]) {
          return cb(
            new BadRequestException('Only PNG, JPG, or PDF files are allowed'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async create(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: CreateReadingHistoryRequest,
    @Req() req: any,
  ) {
    return await this.service.create(file, {
      name: body.name,
      collectionName: body.collectionName,
      visibility: body.visibility,
      voice: body.voice,
      lang: body.lang,
      createdByUserId: req.user.userId,
      metaUser: req.user,
    });
  }

  @Post(':historyId/retry')
  @Permissions([
    'READING_HISTORY.UPDATE',
    'READING_HISTORY.CREATE',
    'OCR.UPDATE',
    'OCR.CREATE',
    'TTS.UPDATE',
    'TTS.CREATE',
  ])
  @UseGuards(AuthGuard('jwt'), PermissionGuard)
  async retry(@Param() params: FindOneReadingHistoryRequest) {
    return await this.service.retry(params);
  }

  @Patch(':historyId')
  @Permissions(['READING_HISTORY.UPDATE'])
  @UseGuards(AuthGuard('jwt'), PermissionGuard)
  async update(
    @Param() params: FindOneReadingHistoryRequest,
    @Body() body: UpdateReadingHistoryRequest,
  ) {
    return await this.service.update({
      ...body,
      historyId: params.historyId,
    });
  }

  @Post(':historyId/restore')
  @Permissions(['READING_HISTORY.DELETE'])
  @UseGuards(AuthGuard('jwt'), PermissionGuard)
  async restore(@Param() params: FindOneReadingHistoryRequest) {
    return await this.service.restore(params.historyId);
  }

  @Delete(':historyId')
  @Permissions(['READING_HISTORY.DELETE'])
  @UseGuards(AuthGuard('jwt'), PermissionGuard)
  async delete(
    @Param() params: FindOneReadingHistoryRequest,
    @Query() query: DeleteReadingHistoryRequest,
  ) {
    return await this.service.delete({
      historyId: params.historyId,
      isForceDelete: query.isForceDelete,
    });
  }
}
