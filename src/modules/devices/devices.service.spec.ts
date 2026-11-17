import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { DevicesService } from './devices.service';

describe('DevicesService', () => {
  const mockDeviceModel = {
    create: jest.fn(),
    findAll: jest.fn(),
    findOne: jest.fn(),
    findAndCountAll: jest.fn(),
    update: jest.fn(),
    restore: jest.fn(),
    destroy: jest.fn(),
  };

  const mockUserModel = {
    update: jest.fn(),
  };

  const mockReadingHistoryModel = {
    create: jest.fn(),
    findByPk: jest.fn(),
  };

  let service: DevicesService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new DevicesService(
      mockDeviceModel as any,
      mockUserModel as any,
      mockReadingHistoryModel as any,
    );
  });

  it('creates a device with SHA-256 apiKeyHash and returns one-time raw apiKey', async () => {
    mockDeviceModel.create.mockImplementation(async (data) => ({
      ...data,
      get: () => ({ ...data }),
    }));

    const res = await service.create({
      serialNumber: 'SR-RPI4-001',
      createdByUserId: 'admin-1',
      metaUser: { userId: 'admin-1' },
    });

    expect(res.serialNumber).toBe('SR-RPI4-001');
    expect(res.apiKey).toMatch(/^sr_[0-9a-f]{48}$/);
    expect(res.apiKeyHash).toBeUndefined();
    expect(mockDeviceModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        serialNumber: 'SR-RPI4-001',
        apiKeyHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    );
  });

  it('validates device credentials using SHA-256 hash', async () => {
    mockDeviceModel.findOne.mockResolvedValue({
      deviceId: 'dev-1',
      serialNumber: 'SR-RPI4-001',
    });

    const valid = await service.validateDeviceCredentials(
      'SR-RPI4-001',
      'sr_testkey',
    );
    expect(valid).toBeTruthy();
    expect(mockDeviceModel.findOne).toHaveBeenCalledWith({
      where: {
        serialNumber: 'SR-RPI4-001',
        apiKeyHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
  });

  it('starts a NEW session by creating an initial ReadingHistory row and binding activeReadingHistoryId', async () => {
    mockDeviceModel.findOne.mockResolvedValue({
      deviceId: 'dev-1',
      serialNumber: 'SR-RPI4-001',
      status: 'CONNECTED',
    });
    mockReadingHistoryModel.create.mockResolvedValue({
      historyId: 'hist-new-1',
    });

    const res = await service.startSession('user-1', {
      serialNumber: 'SR-RPI4-001',
      sessionMode: 'NEW',
      sessionTitle: 'Bab 1 Fisika',
      language: 'id',
      speed: 1.25,
      volume: 85,
    });

    expect(mockReadingHistoryModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Bab 1 Fisika',
        pageCount: 0,
        pages: [],
        createdByUserId: 'user-1',
        createdByDeviceId: 'dev-1',
      }),
    );
    expect(mockDeviceModel.update).toHaveBeenCalledWith(
      expect.objectContaining({
        activeReadingHistoryId: 'hist-new-1',
        activeSessionUserId: 'user-1',
      }),
      { where: { deviceId: 'dev-1' } },
    );
    expect(res.activeReadingHistoryId).toBe('hist-new-1');
    expect(res.sessionMode).toBe('NEW');
  });

  it('starts a CONTINUE session with an existing readingHistoryId', async () => {
    mockDeviceModel.findOne.mockResolvedValue({
      deviceId: 'dev-1',
      serialNumber: 'SR-RPI4-001',
    });
    mockReadingHistoryModel.findByPk.mockResolvedValue({
      historyId: 'hist-existing-99',
    });

    const res = await service.startSession('user-1', {
      serialNumber: 'SR-RPI4-001',
      sessionMode: 'CONTINUE',
      readingHistoryId: 'hist-existing-99',
    });

    expect(res.activeReadingHistoryId).toBe('hist-existing-99');
    expect(res.sessionMode).toBe('CONTINUE');
  });

  it('throws BadRequestException when CONTINUE session is missing readingHistoryId', async () => {
    mockDeviceModel.findOne.mockResolvedValue({
      deviceId: 'dev-1',
      serialNumber: 'SR-RPI4-001',
    });

    await expect(
      service.startSession('user-1', {
        serialNumber: 'SR-RPI4-001',
        sessionMode: 'CONTINUE',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('throws NotFoundException when pairing an unknown serial number', async () => {
    mockDeviceModel.findOne.mockResolvedValue(null);
    await expect(
      service.pairDeviceToUser('user-1', 'UNKNOWN-SN'),
    ).rejects.toThrow(NotFoundException);
  });

  it('extends active session by 30 minutes via extendSession', async () => {
    const res = await service.extendSession('user-1', 'SR-RPI4-001');
    expect(res.extended).toBe(true);
    expect(res.sessionExpiresAt).toBeInstanceOf(Date);
    expect(mockDeviceModel.update).toHaveBeenCalledWith(
      { sessionExpiresAt: expect.any(Date) },
      { where: { serialNumber: 'SR-RPI4-001', activeSessionUserId: 'user-1' } },
    );
  });

  it('automatically cleans up and unpairs sessions that have been idle for 30 minutes', async () => {
    mockDeviceModel.findAll.mockResolvedValue([{ deviceId: 'dev-expired-1' }]);
    await service.cleanupExpiredSessions();

    expect(mockDeviceModel.update).toHaveBeenCalledWith(
      {
        activeReadingHistoryId: null,
        activeSessionUserId: null,
        sessionExpiresAt: null,
        activeSessionVisibility: null,
      },
      { where: expect.anything() },
    );
    expect(mockUserModel.update).toHaveBeenCalledWith(
      { deviceId: null },
      { where: expect.anything() },
    );
  });

  it('rejects startSession with ConflictException if device already has an active session by another user', async () => {
    mockDeviceModel.findAll.mockResolvedValue([]);
    mockDeviceModel.findOne.mockResolvedValue({
      deviceId: 'dev-1',
      serialNumber: 'SR-RPI4-001',
      activeSessionUserId: 'user-x',
      sessionExpiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });

    await expect(
      service.startSession('user-y', {
        serialNumber: 'SR-RPI4-001',
        sessionMode: 'NEW',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('allows the same user to start/reconfigure a session on their own active device', async () => {
    mockDeviceModel.findAll.mockResolvedValue([]);
    mockDeviceModel.findOne.mockResolvedValue({
      deviceId: 'dev-1',
      serialNumber: 'SR-RPI4-001',
      activeSessionUserId: 'user-x',
      sessionExpiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });
    mockReadingHistoryModel.create.mockResolvedValue({
      historyId: 'hist-new-2',
    });

    const res = await service.startSession('user-x', {
      serialNumber: 'SR-RPI4-001',
      sessionMode: 'NEW',
    });

    expect(res.activeReadingHistoryId).toBe('hist-new-2');
  });

  it('resets all CONNECTED statuses to DISCONNECTED on startup reconciliation', async () => {
    mockDeviceModel.update.mockResolvedValue([2]);

    await service.resetAllConnectionStatuses();

    expect(mockDeviceModel.update).toHaveBeenCalledWith(
      { status: 'DISCONNECTED' },
      { where: { status: 'CONNECTED' } },
    );
  });
});
