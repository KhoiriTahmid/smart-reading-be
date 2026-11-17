import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { DevicesService } from './devices.service';
import { DevicesGateway } from './devices.gateway';
import {
  CreateDeviceRequest,
  DeleteDeviceRequest,
  FindAllDeviceRequest,
  FindOneDeviceRequest,
  PairDeviceRequest,
  StartDeviceSessionRequest,
  UpdateDeviceRequest,
} from './devices.contract';
import { Permissions } from 'src/decorators/permission.decorator';
import { PermissionGuard } from 'src/guards/permission.guard';

@ApiTags('devices')
@ApiBearerAuth()
@Controller('devices')
@UseGuards(AuthGuard('jwt'), PermissionGuard)
export class DevicesController {
  constructor(
    private readonly devicesService: DevicesService,
    private readonly devicesGateway: DevicesGateway,
  ) {}

  @Get()
  @Permissions(['DEVICE.LIST'])
  async findAll(@Query() query: FindAllDeviceRequest) {
    return await this.devicesService.findAll(query);
  }

  @Post('pair')
  async pair(@Body() body: PairDeviceRequest, @Req() req: any) {
    return await this.devicesService.pairDeviceToUser(
      req.user.userId,
      body.serialNumber,
    );
  }

  @Post('unpair')
  async unpair(@Req() req: any) {
    return await this.devicesService.unpairDeviceFromUser(req.user.userId);
  }

  @Post('session/start')
  async startSession(@Body() body: StartDeviceSessionRequest, @Req() req: any) {
    const result = await this.devicesService.startSession(
      req.user.userId,
      body,
    );

    if (body.volume !== undefined) {
      this.devicesGateway.sendCommandToDevice(body.serialNumber, {
        type: 'volume',
        value: body.volume,
      });
    }
    if (body.speed !== undefined) {
      this.devicesGateway.sendCommandToDevice(body.serialNumber, {
        type: 'speed',
        value: body.speed,
      });
    }
    if (body.language !== undefined) {
      this.devicesGateway.sendCommandToDevice(body.serialNumber, {
        type: 'language',
        value: body.language,
      });
    }

    return result;
  }

  @Post('session/extend')
  async extendSession(
    @Body() body: { serialNumber?: string },
    @Req() req: any,
  ) {
    return await this.devicesService.extendSession(
      req.user.userId,
      body?.serialNumber,
    );
  }

  @Post('session/end')
  async endSession(
    @Body() body: { serialNumber?: string },
    @Req() req: any,
  ) {
    return await this.devicesService.endSession(
      req.user.userId,
      body?.serialNumber,
    );
  }

  @Get(':deviceId')
  @Permissions(['DEVICE.DETAIL'])
  async findOne(@Param() params: FindOneDeviceRequest) {
    return await this.devicesService.findOne(params);
  }

  @Post()
  @Permissions(['DEVICE.CREATE'])
  async create(@Body() body: CreateDeviceRequest, @Req() req: any) {
    return await this.devicesService.create({
      ...body,
      createdByUserId: req.user.userId,
      metaUser: req.user,
    });
  }

  @Post(':deviceId/regenerate-key')
  @Permissions(['DEVICE.UPDATE'])
  async regenerateKey(@Param() params: FindOneDeviceRequest) {
    return await this.devicesService.regenerateApiKey(params.deviceId);
  }

  @Patch(':deviceId')
  @Permissions(['DEVICE.UPDATE'])
  async update(
    @Param() params: FindOneDeviceRequest,
    @Body() body: UpdateDeviceRequest,
  ) {
    return await this.devicesService.update({
      ...body,
      deviceId: params.deviceId,
    });
  }

  @Post(':deviceId/restore')
  @Permissions(['DEVICE.DELETE'])
  async restore(@Param() params: FindOneDeviceRequest) {
    return await this.devicesService.restore(params.deviceId);
  }

  @Delete(':deviceId')
  @Permissions(['DEVICE.DELETE'])
  async delete(
    @Param() params: FindOneDeviceRequest,
    @Query() query: DeleteDeviceRequest,
  ) {
    return await this.devicesService.delete({
      deviceId: params.deviceId,
      isForceDelete: query.isForceDelete,
    });
  }
}
