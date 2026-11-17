import { Module } from '@nestjs/common';
import { DevicesService } from './devices.service';
import { DevicesController } from './devices.controller';
import { DevicesGateway } from './devices.gateway';
import { SequelizeModule } from '@nestjs/sequelize';
import { DeviceModel } from './devices.entity';
import { UserModel } from '../users/users.entity';
import { ReadingHistoryModel } from '../reading-history/readingHistory.entity';

@Module({
  imports: [
    SequelizeModule.forFeature([DeviceModel, UserModel, ReadingHistoryModel]),
  ],
  providers: [DevicesService, DevicesGateway],
  controllers: [DevicesController],
  exports: [DevicesService, DevicesGateway],
})
export class DevicesModule {}
