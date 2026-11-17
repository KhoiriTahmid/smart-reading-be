import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { DeviceModel } from './devices.entity';
import {
  CreateDeviceRequest,
  UpdateDeviceRequest,
  FindAllDeviceRequest,
  FindOneDeviceRequest,
  DeleteDeviceRequest,
  StartDeviceSessionRequest,
} from './devices.contract';
import { FindAndCountOptions, Op, UniqueConstraintError } from 'sequelize';
import { UserModel } from '../users/users.entity';
import { ReadingHistoryModel } from '../reading-history/readingHistory.entity';
import { ReadingStatus } from '../reading-history/readingHistory.constants';
import { generatePaginationResponse } from 'src/helpers/parse';
import { v4 as uuidv4 } from 'uuid';
import { createHash, randomBytes } from 'crypto';
import { BaseUserInfoRequest } from '../common/base.contract';

export const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes of inactivity

@Injectable()
export class DevicesService {
  constructor(
    @InjectModel(DeviceModel)
    private readonly deviceModel: typeof DeviceModel,
    @InjectModel(UserModel)
    private readonly userModel: typeof UserModel,
    @InjectModel(ReadingHistoryModel)
    private readonly readingHistoryModel: typeof ReadingHistoryModel,
  ) {}

  private hashApiKey(rawKey: string): string {
    return createHash('sha256').update(rawKey).digest('hex');
  }

  async cleanupExpiredSessions(): Promise<void> {
    const now = new Date();
    const expiredDevices = await this.deviceModel.findAll({
      where: {
        sessionExpiresAt: { [Op.lte]: now },
      },
      attributes: ['deviceId'],
    });

    if (!expiredDevices || expiredDevices.length === 0) return;

    const expiredIds = expiredDevices.map((d) => d.deviceId);
    await this.deviceModel.update(
      {
        activeReadingHistoryId: null,
        activeSessionUserId: null,
        sessionExpiresAt: null,
        activeSessionVisibility: null,
      },
      { where: { deviceId: { [Op.in]: expiredIds } } },
    );

    await this.userModel.update(
      { deviceId: null },
      { where: { deviceId: { [Op.in]: expiredIds } } },
    );
  }

  async resetAllConnectionStatuses(): Promise<void> {
    await this.deviceModel.update(
      { status: 'DISCONNECTED' },
      { where: { status: 'CONNECTED' } },
    );
  }

  async findAll(params: FindAllDeviceRequest) {
    await this.cleanupExpiredSessions().catch(() => undefined);
    const { search, limit, offset, status, connectionStatus } = params;
    let where: Record<string, any> = {};

    if (status === 'archive') where.deletedAt = { [Op.not]: null };
    if (connectionStatus) where.status = connectionStatus;
    if (search) {
      where = {
        ...where,
        [Op.or]: [{ serialNumber: { [Op.iLike]: `%${search}%` } }],
      };
    }

    const options: FindAndCountOptions = {
      where,
      limit,
      offset,
      attributes: { exclude: ['apiKeyHash'] },
      include: [
        { model: UserModel, as: 'createdByUser', attributes: ['name'] },
      ],
      order: [
        ['createdAt', 'DESC'],
        ['serialNumber', 'ASC'],
      ],
      paranoid: status === 'active' ? true : false,
    };

    const { count, rows } = await this.deviceModel.findAndCountAll(options);
    const results = rows.map((v) => v.get());

    return {
      ...generatePaginationResponse({ count, query: params }),
      results,
    };
  }

  async findOne({ deviceId }: FindOneDeviceRequest) {
    const result = await this.deviceModel.findOne({
      where: { deviceId },
      attributes: { exclude: ['apiKeyHash'] },
      include: [
        {
          model: UserModel,
          as: 'createdByUser',
          attributes: { exclude: ['passwordHash', 'refreshTokenHash'] },
        },
      ],
    });
    if (!result) throw new NotFoundException('Device not found');
    return result;
  }

  async create(
    params: CreateDeviceRequest & BaseUserInfoRequest,
  ): Promise<Record<string, any> & { apiKey: string }> {
    const rawKey = `sr_${randomBytes(24).toString('hex')}`;
    const apiKeyHash = this.hashApiKey(rawKey);

    try {
      const result = await this.deviceModel.create({
        ...params,
        deviceId: uuidv4(),
        apiKeyHash,
        status: 'DISCONNECTED',
      });
      const plain = result.get({ plain: true }) as Record<string, any>;
      delete plain.apiKeyHash;
      return {
        ...plain,
        apiKey: rawKey,
      };
    } catch (err) {
      if (err instanceof UniqueConstraintError) {
        throw new ConflictException('Serial number already registered');
      }
      throw err;
    }
  }

  async regenerateApiKey(deviceId: string) {
    const device = await this.findOne({ deviceId });
    const rawKey = `sr_${randomBytes(24).toString('hex')}`;
    const apiKeyHash = this.hashApiKey(rawKey);

    await this.deviceModel.update({ apiKeyHash }, { where: { deviceId } });

    return {
      deviceId: device.deviceId,
      serialNumber: device.serialNumber,
      apiKey: rawKey,
    };
  }

  async validateDeviceCredentials(serialNumber: string, apiKey: string) {
    if (!serialNumber || !apiKey) return null;
    await this.cleanupExpiredSessions().catch(() => undefined);
    const apiKeyHash = this.hashApiKey(apiKey);
    return await this.deviceModel.findOne({
      where: { serialNumber, apiKeyHash },
    });
  }

  private assertDeviceNotOccupiedByOtherUser(
    device: DeviceModel,
    userId: string,
  ): void {
    const isOccupied =
      device.activeSessionUserId &&
      device.activeSessionUserId !== userId &&
      device.sessionExpiresAt &&
      new Date(device.sessionExpiresAt) > new Date();

    if (isOccupied) {
      throw new ConflictException(
        `Perangkat "${device.serialNumber}" sedang digunakan dalam sesi aktif oleh pengguna lain. Silakan tunggu hingga sesi selesai atau gunakan perangkat lain.`,
      );
    }
  }

  async pairDeviceToUser(userId: string, serialNumber: string) {
    await this.cleanupExpiredSessions().catch(() => undefined);
    const device = await this.deviceModel.findOne({
      where: { serialNumber },
      attributes: { exclude: ['apiKeyHash'] },
    });
    if (!device) {
      throw new NotFoundException(
        `Device with serial number "${serialNumber}" was not found`,
      );
    }

    this.assertDeviceNotOccupiedByOtherUser(device, userId);

    await this.userModel.update(
      { deviceId: null },
      { where: { deviceId: device.deviceId, userId: { [Op.ne]: userId } } },
    );

    await this.userModel.update(
      { deviceId: device.deviceId },
      { where: { userId } },
    );

    const sessionExpiresAt = new Date(Date.now() + SESSION_IDLE_TIMEOUT_MS);
    await this.deviceModel.update(
      {
        activeSessionUserId: userId,
        sessionExpiresAt,
      },
      { where: { deviceId: device.deviceId } },
    );

    return device;
  }

  async unpairDeviceFromUser(userId: string) {
    await this.deviceModel.update(
      {
        activeReadingHistoryId: null,
        activeSessionUserId: null,
        sessionExpiresAt: null,
        activeSessionVisibility: null,
      },
      { where: { activeSessionUserId: userId } },
    );

    await this.userModel.update({ deviceId: null }, { where: { userId } });
    return { unpaired: true };
  }

  async startSession(userId: string, payload: StartDeviceSessionRequest) {
    await this.cleanupExpiredSessions().catch(() => undefined);
    const device = await this.deviceModel.findOne({
      where: { serialNumber: payload.serialNumber },
      attributes: { exclude: ['apiKeyHash'] },
    });
    if (!device) {
      throw new NotFoundException(
        `Device with serial number "${payload.serialNumber}" was not found`,
      );
    }

    this.assertDeviceNotOccupiedByOtherUser(device, userId);

    await this.userModel.update(
      { deviceId: null },
      { where: { deviceId: device.deviceId, userId: { [Op.ne]: userId } } },
    );

    await this.userModel.update(
      { deviceId: device.deviceId },
      { where: { userId } },
    );

    const visibility = payload.visibility ?? 'PRIVATE';
    let activeReadingHistoryId: string | null = null;

    if (payload.sessionMode === 'NEW') {
      const title =
        payload.sessionTitle?.trim() ||
        `Sesi Membaca - ${new Date().toLocaleDateString('id-ID')}`;
      const newHistory = await this.readingHistoryModel.create({
        historyId: uuidv4(),
        name: title,
        status: ReadingStatus.COMPLETED,
        visibility,
        voice: 'female',
        pageCount: 0,
        pages: [],
        extractedText: null,
        audioUrl: null,
        createdByUserId: userId,
        createdByDeviceId: device.deviceId,
        metaUser: { userId },
        metaDevice: {
          serialNumber: device.serialNumber,
          sessionConfig: {
            language: payload.language ?? 'id',
            speed: payload.speed ?? 1.0,
            volume: payload.volume ?? 80,
            visibility,
          },
        },
      });
      activeReadingHistoryId = newHistory.historyId;
    } else if (payload.sessionMode === 'CONTINUE') {
      if (!payload.readingHistoryId) {
        throw new BadRequestException(
          'readingHistoryId is required when sessionMode is CONTINUE',
        );
      }
      const existingHistory = await this.readingHistoryModel.findByPk(
        payload.readingHistoryId,
      );
      if (!existingHistory) {
        throw new NotFoundException('Selected reading history was not found');
      }
      if (payload.visibility) {
        await existingHistory.update({ visibility: payload.visibility });
      }
      activeReadingHistoryId = existingHistory.historyId;
    } else {
      activeReadingHistoryId = null;
    }

    const sessionExpiresAt = new Date(Date.now() + SESSION_IDLE_TIMEOUT_MS);
    await this.deviceModel.update(
      {
        activeReadingHistoryId,
        activeSessionUserId: userId,
        sessionExpiresAt,
        activeSessionVisibility: visibility,
      },
      { where: { deviceId: device.deviceId } },
    );

    const updatedDevice = await this.findOne({ deviceId: device.deviceId });

    return {
      device: updatedDevice,
      activeReadingHistoryId,
      sessionMode: payload.sessionMode,
      visibility,
      sessionExpiresAt,
    };
  }

  async extendSession(userId: string, serialNumber?: string) {
    const whereClause: Record<string, any> = serialNumber
      ? { serialNumber, activeSessionUserId: userId }
      : { activeSessionUserId: userId };

    const sessionExpiresAt = new Date(Date.now() + SESSION_IDLE_TIMEOUT_MS);
    await this.deviceModel.update({ sessionExpiresAt }, { where: whereClause });

    return {
      extended: true,
      sessionExpiresAt,
    };
  }

  async endSession(userId: string, serialNumber?: string) {
    const whereClause: Record<string, any> = serialNumber
      ? { serialNumber, activeSessionUserId: userId }
      : { activeSessionUserId: userId };

    await this.deviceModel.update(
      {
        activeReadingHistoryId: null,
        activeSessionUserId: null,
        sessionExpiresAt: null,
        activeSessionVisibility: null,
      },
      { where: whereClause },
    );

    return { ended: true };
  }

  async markConnectionStatus(
    serialNumber: string,
    status: 'CONNECTED' | 'DISCONNECTED',
  ) {
    await this.deviceModel.update(
      { status, lastSeenAt: new Date().toISOString() },
      { where: { serialNumber } },
    );
  }

  async update({
    deviceId,
    ...params
  }: UpdateDeviceRequest & { deviceId: string }) {
    const result = await this.deviceModel.update(params, {
      where: { deviceId },
    });
    return result;
  }

  async restore(deviceId: string) {
    await this.deviceModel.restore({ where: { deviceId } });
    return 'success';
  }

  async delete({
    deviceId,
    isForceDelete,
  }: DeleteDeviceRequest & { deviceId: string }) {
    await this.deviceModel.destroy({
      where: { deviceId },
      force: isForceDelete,
    });
    return 'success';
  }
}
