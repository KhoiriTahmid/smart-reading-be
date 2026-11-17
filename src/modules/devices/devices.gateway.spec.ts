import { WebSocket } from 'ws';
import { DevicesGateway } from './devices.gateway';

describe('DevicesGateway', () => {
  const mockDevicesService = {
    resetAllConnectionStatuses: jest.fn().mockResolvedValue(undefined),
    validateDeviceCredentials: jest.fn(),
    markConnectionStatus: jest.fn().mockResolvedValue(undefined),
  };

  let gateway: DevicesGateway;

  function createMockSocket() {
    const handlers: Record<string, (...args: any[]) => void> = {};
    return {
      readyState: WebSocket.OPEN,
      send: jest.fn(),
      close: jest.fn(),
      terminate: jest.fn(),
      ping: jest.fn(),
      on: jest.fn((event: string, cb: (...args: any[]) => void) => {
        handlers[event] = cb;
      }),
      emit: (event: string, ...args: any[]) => {
        handlers[event]?.(...args);
      },
    } as any;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    gateway = new DevicesGateway(mockDevicesService as any);
  });

  afterEach(() => {
    gateway.onModuleDestroy();
  });

  it('reconciles all device statuses to DISCONNECTED on startup (afterInit)', async () => {
    await gateway.afterInit();
    expect(mockDevicesService.resetAllConnectionStatuses).toHaveBeenCalledTimes(1);
  });

  it('rejects device connection with missing or invalid credentials', async () => {
    const sock1 = createMockSocket();
    await gateway.handleConnection(sock1, {
      url: '/ws?role=device&serial=SR-RPI4-001',
      headers: {},
    } as any);
    expect(sock1.close).toHaveBeenCalledWith(4001, 'Missing device credentials');

    mockDevicesService.validateDeviceCredentials.mockResolvedValueOnce(null);
    const sock2 = createMockSocket();
    await gateway.handleConnection(sock2, {
      url: '/ws?role=device&serial=SR-RPI4-001&key=sr_bad',
      headers: {},
    } as any);
    expect(sock2.close).toHaveBeenCalledWith(4003, 'Invalid device credentials');
  });

  it('connects valid device, relays telemetry/state to subscribed clients, and routes commands back to device', async () => {
    mockDevicesService.validateDeviceCredentials.mockResolvedValue({
      deviceId: 'dev-1',
      serialNumber: 'SR-RPI4-001',
    });

    const clientSock = createMockSocket();
    await gateway.handleConnection(clientSock, {
      url: '/ws?role=client&serial=SR-RPI4-001',
      headers: {},
    } as any);

    // Initially offline
    expect(clientSock.send).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'status',
        connected: false,
        message: 'Waiting for device SR-RPI4-001...',
      }),
    );

    // Connect device
    const deviceSock = createMockSocket();
    await gateway.handleConnection(deviceSock, {
      url: '/ws?role=device&serial=SR-RPI4-001&key=sr_valid',
      headers: {},
    } as any);

    expect(mockDevicesService.markConnectionStatus).toHaveBeenCalledWith(
      'SR-RPI4-001',
      'CONNECTED',
    );
    expect(clientSock.send).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'status',
        connected: true,
        message: 'Device SR-RPI4-001 online',
      }),
    );

    // Device sends telemetry -> broadcasted to client
    const telemetryPayload = {
      type: 'telemetry',
      cpuTemp: 46.2,
      cpuLoad: 22,
      ramUsage: 45,
      wpm: 150,
      ts: 1700000000000,
    };
    deviceSock.emit('message', Buffer.from(JSON.stringify(telemetryPayload)));
    expect(clientSock.send).toHaveBeenCalledWith(JSON.stringify(telemetryPayload));

    // Client sends command -> routed to device
    const cmdPayload = { type: 'flip', step: 1 };
    clientSock.emit('message', Buffer.from(JSON.stringify(cmdPayload)));
    expect(deviceSock.send).toHaveBeenCalledWith(JSON.stringify(cmdPayload));
  });

  it('marks device DISCONNECTED and notifies clients when heartbeat ping times out (abrupt power-off)', async () => {
    mockDevicesService.validateDeviceCredentials.mockResolvedValue({
      deviceId: 'dev-1',
      serialNumber: 'SR-RPI4-001',
    });

    const clientSock = createMockSocket();
    await gateway.handleConnection(clientSock, {
      url: '/ws?role=client&serial=SR-RPI4-001',
      headers: {},
    } as any);

    const deviceSock = createMockSocket();
    await gateway.handleConnection(deviceSock, {
      url: '/ws?role=device&serial=SR-RPI4-001&key=sr_valid',
      headers: {},
    } as any);

    // Tick 1: gateway sends ping and sets isAlive = false
    (gateway as any).runHeartbeat();
    expect(deviceSock.ping).toHaveBeenCalledTimes(1);
    expect(deviceSock.isAlive).toBe(false);

    // Simulate Pi responding with pong on Tick 1
    deviceSock.emit('pong');
    expect(deviceSock.isAlive).toBe(true);

    // Tick 2: gateway sends ping and sets isAlive = false
    (gateway as any).runHeartbeat();
    expect(deviceSock.ping).toHaveBeenCalledTimes(2);
    expect(deviceSock.isAlive).toBe(false);

    // Simulate Pi turned off (no pong arrives before Tick 3)
    (gateway as any).runHeartbeat();
    expect(deviceSock.terminate).toHaveBeenCalledTimes(1);
    expect(mockDevicesService.markConnectionStatus).toHaveBeenCalledWith(
      'SR-RPI4-001',
      'DISCONNECTED',
    );
    expect(clientSock.send).toHaveBeenLastCalledWith(
      expect.stringContaining('"connected":false'),
    );
  });
});
