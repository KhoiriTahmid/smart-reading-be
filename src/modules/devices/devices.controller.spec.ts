import { DevicesController } from './devices.controller';

describe('DevicesController', () => {
  const mockDevicesService = {
    findAll: jest.fn(),
    findOne: jest.fn(),
    create: jest.fn(),
    regenerateApiKey: jest.fn(),
    pairDeviceToUser: jest.fn(),
    unpairDeviceFromUser: jest.fn(),
    startSession: jest.fn(),
    endSession: jest.fn(),
    update: jest.fn(),
    restore: jest.fn(),
    delete: jest.fn(),
  };

  const mockDevicesGateway = {
    sendCommandToDevice: jest.fn(),
  };

  let controller: DevicesController;

  beforeEach(() => {
    jest.clearAllMocks();
    controller = new DevicesController(
      mockDevicesService as any,
      mockDevicesGateway as any,
    );
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('pairs a device to the authenticated user', async () => {
    mockDevicesService.pairDeviceToUser.mockResolvedValue({
      deviceId: 'dev-1',
      serialNumber: 'SR-RPI4-001',
    });

    const res = await controller.pair(
      { serialNumber: 'SR-RPI4-001' },
      { user: { userId: 'u-1' } },
    );

    expect(mockDevicesService.pairDeviceToUser).toHaveBeenCalledWith(
      'u-1',
      'SR-RPI4-001',
    );
    expect(res.serialNumber).toBe('SR-RPI4-001');
  });

  it('starts a session and forwards volume/speed/language commands to gateway', async () => {
    mockDevicesService.startSession.mockResolvedValue({
      activeReadingHistoryId: 'hist-1',
      sessionMode: 'NEW',
    });

    await controller.startSession(
      {
        serialNumber: 'SR-RPI4-001',
        sessionMode: 'NEW',
        sessionTitle: 'Bab 1',
        volume: 85,
        speed: 1.25,
        language: 'id',
      },
      { user: { userId: 'u-1' } },
    );

    expect(mockDevicesGateway.sendCommandToDevice).toHaveBeenCalledWith(
      'SR-RPI4-001',
      { type: 'volume', value: 85 },
    );
    expect(mockDevicesGateway.sendCommandToDevice).toHaveBeenCalledWith(
      'SR-RPI4-001',
      { type: 'speed', value: 1.25 },
    );
    expect(mockDevicesGateway.sendCommandToDevice).toHaveBeenCalledWith(
      'SR-RPI4-001',
      { type: 'language', value: 'id' },
    );
  });
});
