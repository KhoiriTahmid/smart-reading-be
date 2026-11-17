import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Logger, OnModuleDestroy } from '@nestjs/common';
import { IncomingMessage } from 'http';
import { RawData, Server, WebSocket } from 'ws';
import { DevicesService } from './devices.service';

interface TrackedSocket extends WebSocket {
  role?: 'device' | 'client';
  serialNumber?: string;
  isAlive?: boolean;
}

@WebSocketGateway({ path: '/ws' })
export class DevicesGateway
  implements
    OnGatewayInit,
    OnGatewayConnection,
    OnGatewayDisconnect,
    OnModuleDestroy
{
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(DevicesGateway.name);
  private heartbeatTimer?: NodeJS.Timeout;

  /** Map serialNumber -> active Raspberry Pi WebSocket */
  private readonly deviceSockets = new Map<string, TrackedSocket>();

  /** Map serialNumber -> Set of browser client WebSockets */
  private readonly clientRooms = new Map<string, Set<TrackedSocket>>();

  /** Last known telemetry/state per serialNumber so new web clients get immediate snapshot */
  private readonly lastSnapshots = new Map<
    string,
    { telemetry?: any; state?: any; status?: any }
  >();

  constructor(private readonly devicesService: DevicesService) {}

  async afterInit() {
    try {
      await this.devicesService.resetAllConnectionStatuses();
      this.logger.log(
        'Startup reconciliation: all device statuses marked DISCONNECTED',
      );
    } catch (err) {
      this.logger.error('Failed to reset connection statuses on boot', err);
    }

    // Ping device sockets every 5 seconds to detect dropped/turned-off hardware
    this.heartbeatTimer = setInterval(() => this.runHeartbeat(), 5000);
  }

  onModuleDestroy() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
  }

  private runHeartbeat() {
    for (const [serial, socket] of this.deviceSockets.entries()) {
      if (socket.readyState !== WebSocket.OPEN) {
        this.dropDevice(serial, socket, 'Socket closed unexpectedly');
        continue;
      }

      if (socket.isAlive === false) {
        this.dropDevice(
          serial,
          socket,
          'Heartbeat ping timed out (device unreachable / turned off)',
        );
        continue;
      }

      socket.isAlive = false;
      try {
        socket.ping();
      } catch {
        this.dropDevice(serial, socket, 'Failed to send ping');
      }
    }

    // Clean up closed browser client sockets
    for (const [serial, clients] of this.clientRooms.entries()) {
      for (const client of Array.from(clients)) {
        if (client.readyState !== WebSocket.OPEN) {
          clients.delete(client);
        }
      }
      if (clients.size === 0) {
        this.clientRooms.delete(serial);
      }
    }
  }

  private dropDevice(serial: string, socket: TrackedSocket, reason: string) {
    this.logger.warn(`Device ${serial} disconnected: ${reason}`);
    if (this.deviceSockets.get(serial) === socket) {
      this.deviceSockets.delete(serial);
    }
    this.lastSnapshots.delete(serial);

    try {
      socket.terminate();
    } catch {}

    void this.devicesService.markConnectionStatus(serial, 'DISCONNECTED');
    const statusMsg = {
      type: 'status',
      connected: false,
      message: `Device ${serial} disconnected (${reason})`,
    };
    this.broadcastToClients(serial, statusMsg);
  }

  async handleConnection(client: TrackedSocket, req: IncomingMessage) {
    try {
      const url = new URL(req.url ?? '', 'http://localhost');
      const role = (url.searchParams.get('role') ?? 'client') as
        | 'device'
        | 'client';
      const serial =
        url.searchParams.get('serial') ??
        (req.headers['x-device-serial'] as string | undefined);
      const apiKey =
        url.searchParams.get('key') ??
        (req.headers['x-device-key'] as string | undefined);

      if (role === 'device') {
        if (!serial || !apiKey) {
          client.close(4001, 'Missing device credentials');
          return;
        }
        const device = await this.devicesService.validateDeviceCredentials(
          serial,
          apiKey,
        );
        if (!device) {
          client.close(4003, 'Invalid device credentials');
          return;
        }

        // Drop any prior connection for this serial
        const oldSocket = this.deviceSockets.get(serial);
        if (oldSocket && oldSocket !== client) {
          try {
            oldSocket.terminate();
          } catch {}
        }

        client.role = 'device';
        client.serialNumber = serial;
        client.isAlive = true;
        this.deviceSockets.set(serial, client);
        await this.devicesService.markConnectionStatus(serial, 'CONNECTED');

        client.on('pong', () => {
          client.isAlive = true;
        });

        const statusMsg = {
          type: 'status',
          connected: true,
          message: `Device ${serial} online`,
        };
        this.updateSnapshot(serial, 'status', statusMsg);
        this.broadcastToClients(serial, statusMsg);

        client.on('message', (raw) => {
          client.isAlive = true;
          this.handleDeviceMessage(serial, raw);
        });
        this.logger.log(`Device connected: ${serial}`);
        return;
      }

      // Browser client connection
      client.role = 'client';
      const normalizedSerial = serial?.trim() || '';
      client.serialNumber = normalizedSerial;

      if (!normalizedSerial) {
        client.send(
          JSON.stringify({
            type: 'status',
            connected: false,
            message: 'No device paired to this user account',
          }),
        );
        return;
      }

      if (!this.clientRooms.has(normalizedSerial)) {
        this.clientRooms.set(normalizedSerial, new Set());
      }
      this.clientRooms.get(normalizedSerial)!.add(client);

      const isPiOnline = this.deviceSockets.has(normalizedSerial);

      client.send(
        JSON.stringify({
          type: 'status',
          connected: isPiOnline,
          message: isPiOnline
            ? `Device ${normalizedSerial} is online`
            : `Waiting for device ${normalizedSerial}...`,
        }),
      );

      const snapshot = this.lastSnapshots.get(normalizedSerial);
      if (snapshot?.telemetry && isPiOnline) {
        client.send(JSON.stringify(snapshot.telemetry));
      }
      if (snapshot?.state && isPiOnline) {
        client.send(JSON.stringify(snapshot.state));
      }

      client.on('message', (raw) =>
        this.handleClientMessage(normalizedSerial, raw),
      );
    } catch (err) {
      this.logger.error('WS connection error', err);
      client.close(4000, 'Connection error');
    }
  }

  async handleDisconnect(client: TrackedSocket) {
    const serial = client.serialNumber;
    if (!serial) return;

    if (client.role === 'device') {
      if (this.deviceSockets.get(serial) === client) {
        this.deviceSockets.delete(serial);
        this.lastSnapshots.delete(serial);
        await this.devicesService.markConnectionStatus(serial, 'DISCONNECTED');
        const statusMsg = {
          type: 'status',
          connected: false,
          message: `Device ${serial} disconnected`,
        };
        this.broadcastToClients(serial, statusMsg);
        this.logger.log(`Device disconnected: ${serial}`);
      }
    } else if (client.role === 'client') {
      const room = this.clientRooms.get(serial);
      room?.delete(client);
      if (room && room.size === 0) {
        this.clientRooms.delete(serial);
      }
    }
  }

  private handleDeviceMessage(serial: string, raw: RawData) {
    try {
      const parsed = JSON.parse(raw.toString());
      if (parsed.type === 'telemetry') {
        this.updateSnapshot(serial, 'telemetry', parsed);
      } else if (parsed.type === 'state') {
        this.updateSnapshot(serial, 'state', parsed);
      }
      this.broadcastToClients(serial, parsed);
    } catch {
      // Ignore malformed JSON
    }
  }

  private handleClientMessage(serial: string, raw: RawData) {
    try {
      const parsed = JSON.parse(raw.toString());
      this.sendCommandToDevice(serial, parsed);
    } catch {
      // Ignore malformed JSON
    }
  }

  sendCommandToDevice(serial: string, command: Record<string, any>): boolean {
    if (!serial || serial === 'default') return false;

    const deviceSocket = this.deviceSockets.get(serial);
    if (deviceSocket && deviceSocket.readyState === WebSocket.OPEN) {
      deviceSocket.send(JSON.stringify(command));
      return true;
    }
    return false;
  }

  private updateSnapshot(
    serial: string,
    key: 'telemetry' | 'state' | 'status',
    payload: any,
  ) {
    const current = this.lastSnapshots.get(serial) ?? {};
    current[key] = payload;
    this.lastSnapshots.set(serial, current);
  }

  broadcastToClients(serial: string, payload: Record<string, any>) {
    const msg = JSON.stringify(payload);
    const targets = this.clientRooms.get(serial) ?? new Set<TrackedSocket>();

    for (const sock of targets) {
      if (sock.readyState === WebSocket.OPEN) {
        sock.send(msg);
      }
    }
  }
}
