import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { FindAndCountOptions, Op } from 'sequelize';
import { v4 as uuidv4 } from 'uuid';
import { ReadingHistoryModel } from './readingHistory.entity';
import { UserModel } from '../users/users.entity';
import { DeviceModel } from '../devices/devices.entity';
import { StorageService } from '../storage/storage.service';
import { generatePaginationResponse } from 'src/helpers/parse';
import { BaseUserInfoRequest } from '../common/base.contract';
import {
  ALLOWED_IMAGE_TYPES,
  detectImageType,
  ReadingStatus,
} from './readingHistory.constants';
import {
  DeleteReadingHistoryRequest,
  FindAllReadingHistoryRequest,
  FindOneReadingHistoryRequest,
  MergeReadingHistoriesRequest,
  ReadingHistoryPage,
  ReadingVisibilityType,
  UpdateReadingHistoryRequest,
} from './readingHistory.contract';
import { Queue } from 'bullmq';
import {
  DEFAULT_READING_LANG,
  DEFAULT_READING_VOICE,
  READING_APPEND_JOB_NAME,
  READING_JOB_NAME,
  READING_JOB_OPTIONS,
  READINGS_QUEUE,
  ReadingLang,
  ReadingVoice,
} from './readingHistory.pipeline';
import { InjectQueue } from '@nestjs/bullmq';

@Injectable()
export class ReadingHistoriesService {
  private readonly logger = new Logger(ReadingHistoriesService.name);

  constructor(
    @InjectModel(ReadingHistoryModel)
    private readonly readingHistoryModel: typeof ReadingHistoryModel,
    private readonly storage: StorageService,
    @InjectQueue(READINGS_QUEUE) private readonly queue: Queue,
  ) {}

  private isAdminUser(user?: {
    userId?: string;
    permissions?: Record<string, boolean>;
  }): boolean {
    if (!user) return true;
    return Boolean(
      user.permissions?.['FULL_ACCESS'] ||
      user.permissions?.['USER.LIST'] ||
      user.permissions?.['ROLE.LIST'],
    );
  }

  async findAll(
    params: FindAllReadingHistoryRequest,
    user?: { userId?: string; permissions?: Record<string, boolean> },
  ) {
    const {
      search,
      collectionName,
      visibility,
      source,
      limit,
      offset,
      status = 'active',
      readingStatus,
    } = params;
    const conditions: Record<string, any>[] = [];

    if (status === 'archive')
      conditions.push({ deletedAt: { [Op.not]: null } });
    if (readingStatus) conditions.push({ status: readingStatus });
    if (collectionName) conditions.push({ collectionName });
    if (visibility) conditions.push({ visibility });
    if (source === 'device') {
      conditions.push({ createdByDeviceId: { [Op.not]: null } });
    } else if (source === 'web') {
      conditions.push({ createdByDeviceId: null });
    }
    if (search) {
      conditions.push({
        [Op.or]: [
          { name: { [Op.iLike]: `%${search}%` } },
          { collectionName: { [Op.iLike]: `%${search}%` } },
          { extractedText: { [Op.iLike]: `%${search}%` } },
        ],
      });
    }

    if (user?.userId && !this.isAdminUser(user)) {
      conditions.push({
        [Op.or]: [
          { visibility: 'PUBLIC' },
          { visibility: null },
          { createdByUserId: user.userId },
        ],
      });
    }

    const where: Record<string, any> =
      conditions.length > 0 ? { [Op.and]: conditions } : {};

    const options: FindAndCountOptions = {
      where,
      limit,
      offset,
      include: [
        { model: UserModel, as: 'createdByUser', attributes: ['name'] },
      ],
      order: [['createdAt', 'DESC']],
      paranoid: status === 'active',
    };

    const { count, rows } =
      await this.readingHistoryModel.findAndCountAll(options);
    const results = await Promise.all(rows.map((v) => this.toResponse(v)));

    return {
      ...generatePaginationResponse({ count, query: params }),
      results,
    };
  }

  async findOne(
    { historyId }: FindOneReadingHistoryRequest,
    user?: { userId?: string; permissions?: Record<string, boolean> },
  ) {
    const result = await this.readingHistoryModel.findOne({
      where: { historyId },
      include: [
        {
          model: UserModel,
          as: 'createdByUser',
          attributes: { exclude: ['passwordHash', 'refreshTokenHash'] },
        },
      ],
    });
    if (!result) throw new NotFoundException();

    if (
      user?.userId &&
      !this.isAdminUser(user) &&
      result.visibility === 'PRIVATE' &&
      result.createdByUserId !== user.userId
    ) {
      throw new ForbiddenException(
        'Reading history is private and only accessible to its creator or an administrator',
      );
    }

    return await this.toResponse(result);
  }

  async create(
    file: Express.Multer.File,
    params: {
      name?: string;
      collectionName?: string;
      visibility?: ReadingVisibilityType;
      voice?: ReadingVoice;
      lang?: ReadingLang;
    } & BaseUserInfoRequest,
  ) {
    if (!file) throw new BadRequestException('file is required');

    const detected = detectImageType(file.buffer);
    if (!detected || !ALLOWED_IMAGE_TYPES[detected]) {
      throw new BadRequestException(
        'Only valid PNG, JPG, or PDF files are allowed',
      );
    }

    const historyId = uuidv4();
    const key = `uploads/${historyId}/source.${ALLOWED_IMAGE_TYPES[detected]}`;
    const lang = params.lang ?? DEFAULT_READING_LANG;
    const visibility: ReadingVisibilityType = params.visibility ?? 'PRIVATE';

    await this.storage.put(key, file.buffer, detected);

    let row: ReadingHistoryModel;
    try {
      row = await this.readingHistoryModel.create({
        ...params,
        name: params.name ?? file.originalname,
        collectionName: params.collectionName ?? null,
        visibility,
        voice: params.voice ?? DEFAULT_READING_VOICE,
        metaDevice: { lang, visibility },
        historyId,
        status: ReadingStatus.PENDING,
        sourceFileKey: key,
        sourceMimeType: detected,
      });
    } catch (e) {
      await this.storage.delete(key).catch(() => undefined);
      throw e;
    }

    try {
      await this.enqueue(historyId, lang);
    } catch (e) {
      this.logger.error(
        `Failed to enqueue ${historyId}: ${(e as Error).message}`,
      );
      await row.update({
        status: ReadingStatus.FAILED,
        errorMessage: 'Failed to enqueue job',
      });
      throw new ServiceUnavailableException(
        'Could not queue the reading job. It can be retried later.',
      );
    }

    return await this.toResponse(row);
  }

  async createFromDevice(
    file: Express.Multer.File,
    params: {
      name?: string;
      voice?: ReadingVoice;
      lang?: ReadingLang;
      device: DeviceModel;
    },
  ) {
    if (!file) throw new BadRequestException('file is required');

    const detected = detectImageType(file.buffer);
    if (!detected || !ALLOWED_IMAGE_TYPES[detected]) {
      throw new BadRequestException(
        'Only valid PNG, JPG, or PDF files are allowed',
      );
    }

    const { device } = params;
    const now = new Date();
    const isSessionActive =
      device.sessionExpiresAt && new Date(device.sessionExpiresAt) > now;

    // Refresh the 30-minute inactivity window when the user presses scan on the physical device
    if (isSessionActive && typeof device.update === 'function') {
      await device
        .update({
          sessionExpiresAt: new Date(Date.now() + 30 * 60 * 1000),
        })
        .catch(() => undefined);
    }

    const isSessionValid = device.activeReadingHistoryId && isSessionActive;

    if (isSessionValid && device.activeReadingHistoryId) {
      return await this.appendPagesFromDevice(
        device.activeReadingHistoryId,
        file,
        detected,
        params,
      );
    }

    const historyId = uuidv4();
    const key = `uploads/${historyId}/source.${ALLOWED_IMAGE_TYPES[detected]}`;
    const lang = params.lang ?? DEFAULT_READING_LANG;

    await this.storage.put(key, file.buffer, detected);

    const ownerUserId = device.activeSessionUserId ?? device.createdByUserId;
    const visibility: ReadingVisibilityType =
      device.activeSessionVisibility ?? 'PRIVATE';

    let row: ReadingHistoryModel;
    try {
      row = await this.readingHistoryModel.create({
        historyId,
        name: params.name ?? `Scan ${device.serialNumber}`,
        voice: params.voice ?? DEFAULT_READING_VOICE,
        status: ReadingStatus.PENDING,
        visibility,
        sourceFileKey: key,
        sourceMimeType: detected,
        createdByDeviceId: device.deviceId,
        createdByUserId: ownerUserId,
        metaDevice: {
          serialNumber: device.serialNumber,
          lang,
          visibility,
          source: 'raspberry-pi',
        },
      });
    } catch (e) {
      await this.storage.delete(key).catch(() => undefined);
      throw e;
    }

    try {
      await this.enqueue(historyId, lang);
    } catch (e) {
      this.logger.error(
        `Failed to enqueue device scan ${historyId}: ${(e as Error).message}`,
      );
      await row.update({
        status: ReadingStatus.FAILED,
        errorMessage: 'Failed to enqueue job',
      });
      throw new ServiceUnavailableException(
        'Could not queue the reading job. It can be retried later.',
      );
    }

    const res = await this.toResponse(row);
    return { ...res, startPage: 1 };
  }

  async appendPagesFromDevice(
    existingHistoryId: string,
    file: Express.Multer.File,
    detectedMime: 'image/png' | 'image/jpeg' | 'application/pdf',
    params: {
      voice?: ReadingVoice;
      lang?: ReadingLang;
      device: DeviceModel;
    },
  ) {
    const existing = await this.readingHistoryModel.findByPk(existingHistoryId);
    if (!existing) {
      return await this.createFromDevice(file, {
        ...params,
        device: {
          ...params.device,
          activeReadingHistoryId: null,
        } as unknown as DeviceModel,
      });
    }

    const startPageNumber = (existing.pages?.length ?? 0) + 1;
    const ext = ALLOWED_IMAGE_TYPES[detectedMime];
    const scanKey = `uploads/${existing.historyId}/scan_${startPageNumber}_${Date.now()}.${ext}`;
    const lang = params.lang ?? DEFAULT_READING_LANG;

    await this.storage.put(scanKey, file.buffer, detectedMime);

    await existing.update({
      status: ReadingStatus.PENDING,
      errorMessage: null,
      ...(existing.sourceFileKey
        ? {}
        : { sourceFileKey: scanKey, sourceMimeType: detectedMime }),
    });

    await this.queue.add(
      READING_APPEND_JOB_NAME,
      {
        historyId: existing.historyId,
        scanKey,
        startPageNumber,
        lang,
      },
      {
        ...READING_JOB_OPTIONS,
        jobId: `${existing.historyId}-append-${startPageNumber}-${Date.now()}`,
      },
    );

    const res = await this.toResponse(existing);
    return { ...res, startPage: startPageNumber };
  }

  async getDeviceJobStatus(historyId: string) {
    const data = await this.findOne({ historyId });
    return {
      historyId: data.historyId,
      status: data.status,
      pageCount: data.pageCount,
      extractedText: data.extractedText,
      audioUrl: data.audioUrl,
      pages: (data.pages ?? []).map((p: any) => ({
        pageNumber: p.pageNumber,
        text: p.text,
        ocrText: p.text,
        audioUrl: p.audioUrl,
      })),
      errorMessage: data.errorMessage,
    };
  }

  async mergeHistories(
    params: MergeReadingHistoriesRequest & BaseUserInfoRequest,
  ) {
    const { historyIds, targetName, collectionName, deleteOriginals } = params;
    const rows = await this.readingHistoryModel.findAll({
      where: { historyId: { [Op.in]: historyIds } },
    });

    if (rows.length < 2) {
      throw new BadRequestException(
        'At least 2 valid reading histories are required to merge',
      );
    }

    // Preserve order of historyIds requested by user
    const rowMap = new Map(rows.map((r) => [r.historyId, r]));
    const orderedRows = historyIds
      .map((id) => rowMap.get(id))
      .filter((r): r is ReadingHistoryModel => !!r);

    const combinedPages: ReadingHistoryPage[] = [];
    let nextPageNum = 1;

    for (const row of orderedRows) {
      if (Array.isArray(row.pages) && row.pages.length > 0) {
        for (const p of row.pages) {
          combinedPages.push({
            ...p,
            sourceFileKey: p.sourceFileKey ?? row.sourceFileKey ?? null,
            sourcePageNumber: p.sourcePageNumber ?? p.pageNumber,
            pageNumber: nextPageNum++,
          });
        }
      } else if (row.extractedText) {
        combinedPages.push({
          pageNumber: nextPageNum++,
          text: row.extractedText,
          audioKey: row.audioUrl ?? null,
          sourceFileKey: row.sourceFileKey ?? null,
          sourcePageNumber: 1,
        });
      }
    }

    const combinedText = combinedPages
      .map((p) => p.text?.trim())
      .filter(Boolean)
      .join('\n\n');

    const firstSourceRow = orderedRows.find((r) => r.sourceFileKey);
    const firstAudioKey =
      combinedPages.find((p) => p.audioKey)?.audioKey ??
      orderedRows.find((r) => r.audioUrl)?.audioUrl ??
      null;

    const firstDeviceRow = orderedRows.find((r) => r.createdByDeviceId);

    const merged = await this.readingHistoryModel.create({
      historyId: uuidv4(),
      name: targetName,
      collectionName: collectionName ?? null,
      visibility: params.visibility ?? 'PRIVATE',
      extractedText: combinedText || null,
      audioUrl: firstAudioKey,
      sourceFileKey: firstSourceRow?.sourceFileKey ?? null,
      sourceMimeType: firstSourceRow?.sourceMimeType ?? null,
      pageCount: Math.max(1, combinedPages.length),
      pages: combinedPages,
      voice: orderedRows[0]?.voice ?? DEFAULT_READING_VOICE,
      status: ReadingStatus.COMPLETED,
      createdByUserId: params.createdByUserId,
      createdByDeviceId: firstDeviceRow?.createdByDeviceId ?? null,
      metaUser: params.metaUser,
      metaDevice: {
        mergedFrom: historyIds,
        mergedAt: new Date().toISOString(),
      },
    });

    if (deleteOriginals) {
      await this.readingHistoryModel.destroy({
        where: { historyId: { [Op.in]: historyIds } },
        force: false,
      });
    }

    return await this.toResponse(merged);
  }

  private async enqueue(historyId: string, lang?: ReadingLang) {
    await this.queue.add(
      READING_JOB_NAME,
      { historyId, ...(lang ? { lang } : {}) },
      { ...READING_JOB_OPTIONS, jobId: historyId },
    );
  }

  /** Re-run a FAILED reading. OCR is skipped if the text was already saved. */
  async retry({ historyId }: FindOneReadingHistoryRequest) {
    const row = await this.readingHistoryModel.findByPk(historyId);
    if (!row) throw new NotFoundException();
    if (row.status !== ReadingStatus.FAILED) {
      throw new BadRequestException('Only failed readings can be retried');
    }

    const existing = await this.queue.getJob(historyId);
    if (existing) {
      try {
        await existing.remove();
      } catch {
        throw new ConflictException(
          'The job is still active, try again shortly',
        );
      }
    }

    await row.update({ status: ReadingStatus.PENDING, errorMessage: null });
    await this.enqueue(historyId);
    return await this.toResponse(row);
  }

  async update({
    historyId,
    ...params
  }: UpdateReadingHistoryRequest & { historyId: string }) {
    const result = await this.readingHistoryModel.update(params, {
      where: { historyId },
    });
    return result;
  }

  async restore(historyId: string) {
    await this.readingHistoryModel.restore({ where: { historyId } });
    return 'success';
  }

  async delete({
    historyId,
    isForceDelete,
  }: DeleteReadingHistoryRequest & { historyId: string }) {
    if (isForceDelete) {
      const row = await this.readingHistoryModel.findOne({
        where: { historyId },
        paranoid: false,
      });
      if (row) {
        const pageAudioKeys = (
          Array.isArray(row.pages)
            ? row.pages.map((p) => p.audioKey).filter(Boolean)
            : []
        ) as string[];

        const pageSourceKeys = (
          Array.isArray(row.pages)
            ? row.pages.map((p) => p.sourceFileKey).filter(Boolean)
            : []
        ) as string[];

        const keys = [
          row.sourceFileKey,
          row.audioUrl,
          ...pageAudioKeys,
          ...pageSourceKeys,
        ].filter((k): k is string => !!k);
        const uniqueKeys = Array.from(new Set(keys));
        await Promise.all(
          uniqueKeys.map((k) =>
            this.storage
              .delete(k)
              .catch((err) =>
                this.logger.warn(`Failed to delete ${k}: ${err.message}`),
              ),
          ),
        );
      }
    }

    await this.readingHistoryModel.destroy({
      where: { historyId },
      force: isForceDelete,
    });
    return 'success';
  }

  /** Swap bucket keys for fresh presigned URLs and hide internals. */
  private async toResponse(row: ReadingHistoryModel) {
    const { sourceFileKey, ...data } = row.get({ plain: true });

    const [imageUrl, audioUrl] = await Promise.all([
      sourceFileKey ? this.storage.getPresignedUrl(sourceFileKey) : null,
      data.audioUrl ? this.storage.getPresignedUrl(data.audioUrl) : null,
    ]);

    const pages = Array.isArray(data.pages)
      ? await Promise.all(
          data.pages.map(async (page: any) => {
            const pageSourceKey = page.sourceFileKey;
            const pageImageUrl = pageSourceKey
              ? pageSourceKey === sourceFileKey
                ? imageUrl
                : await this.storage.getPresignedUrl(pageSourceKey)
              : imageUrl;
            const { sourceFileKey: _hiddenSourceKey, ...restPage } = page;
            return {
              ...restPage,
              imageUrl: pageImageUrl,
              audioUrl: page.audioKey
                ? await this.storage.getPresignedUrl(page.audioKey)
                : null,
            };
          }),
        )
      : data.pages;

    return { ...data, pages, imageUrl, audioUrl };
  }
}
