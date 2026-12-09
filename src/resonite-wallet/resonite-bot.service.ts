import {
  Injectable,
  Logger,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  HubConnection,
  HubConnectionBuilder,
  HubConnectionState,
  HttpTransportType,
  LogLevel,
} from '@microsoft/signalr';
import { randomInt, randomUUID } from 'node:crypto';

type ResoniteSession = {
  userId: string;
  token: string;
};

function randomUid(): string {
  let out = '';
  for (let i = 0; i < 64; i++) out += String(randomInt(10));
  return out;
}

@Injectable()
export class ResoniteBotService implements OnModuleDestroy {
  private readonly logger = new Logger(ResoniteBotService.name);
  private session: ResoniteSession | null = null;
  private hub: HubConnection | null = null;
  private connecting: Promise<void> | null = null;
  private readonly uid = randomUid();
  private readonly machineId = randomUUID();

  isConfigured(): boolean {
    return Boolean(
      process.env.RESONITE_BOT_USERNAME && process.env.RESONITE_BOT_PASSWORD,
    );
  }

  getBotUserId(): string | null {
    return (
      process.env.RESONITE_BOT_USER_ID?.trim() ||
      this.session?.userId ||
      null
    );
  }

  async onModuleDestroy() {
    if (this.hub) {
      await this.hub.stop().catch(() => {});
      this.hub = null;
    }
    this.session = null;
  }

  private async reconnect(): Promise<void> {
    if (!this.connecting) {
      this.connecting = this.connect().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  private async connect(): Promise<void> {
    const username = process.env.RESONITE_BOT_USERNAME;
    const password = process.env.RESONITE_BOT_PASSWORD;
    if (!username || !password) {
      throw new ServiceUnavailableException(
        'Resonite Bot OTP is not configured',
      );
    }

    const previous = this.hub;
    this.hub = null;
    this.session = null;
    await previous?.stop().catch(() => {});

    const loginRes = await fetch('https://api.resonite.com/userSessions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        UID: this.uid,
      },
      body: JSON.stringify({
        username,
        authentication: { $type: 'password', password },
        secretMachineId: this.machineId,
        rememberMe: true,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!loginRes.ok) {
      this.logger.error(
        `Resonite bot login failed with HTTP ${loginRes.status}`,
      );
      throw new ServiceUnavailableException(
        'Resonite authentication service is unavailable',
      );
    }

    const loginJson = (await loginRes.json()) as {
      entity?: { userId?: string; token?: string };
    };
    const userId = loginJson?.entity?.userId;
    const token = loginJson?.entity?.token;
    if (!userId || !token) {
      throw new ServiceUnavailableException(
        'Resonite authentication service returned an invalid session',
      );
    }

    this.session = { userId, token };
    const authHeader = `res ${userId}:${token}`;

    try {
      const negotiate = await fetch('https://api.resonite.com/hub/negotiate', {
        method: 'POST',
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(15_000),
      });
      if (!negotiate.ok) {
        throw new Error(`Hub negotiate failed: ${negotiate.status}`);
      }

      const connection = new HubConnectionBuilder()
        .withUrl('https://api.resonite.com/hub', {
          headers: {
            Authorization: authHeader,
            UID: this.uid,
            SecretClientAccessKey: '',
          },
          skipNegotiation: true,
          transport: HttpTransportType.WebSockets,
        })
        .withAutomaticReconnect()
        .configureLogging(LogLevel.Error)
        .build();

      this.hub = connection;
      await connection.start();
      this.logger.log(`Resonite bot connected as ${userId}`);
    } catch (error) {
      await this.hub?.stop().catch(() => {});
      this.hub = null;
      this.session = null;
      this.logger.error(
        `Failed to connect Resonite hub: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ServiceUnavailableException(
        'Resonite bot connection is unavailable',
      );
    }
  }

  private async ensureConnection(): Promise<{
    hub: HubConnection;
    session: ResoniteSession;
  }> {
    if (this.hub?.state === HubConnectionState.Reconnecting) {
      throw new ServiceUnavailableException(
        'Resonite bot is reconnecting; please retry shortly',
      );
    }
    if (
      !this.hub ||
      !this.session ||
      this.hub.state === HubConnectionState.Disconnected
    ) {
      await this.reconnect();
    }
    if (
      !this.hub ||
      !this.session ||
      this.hub.state !== HubConnectionState.Connected
    ) {
      throw new ServiceUnavailableException(
        'Resonite bot connection is unavailable',
      );
    }
    return { hub: this.hub, session: this.session };
  }

  async sendOtpMessage(
    targetUserId: string,
    code: string,
    lang = 'ja',
  ): Promise<void> {
    const normalizedLang = lang.slice(0, 2).toLowerCase();
    const message =
      normalizedLang === 'en'
        ? `ZouBank Wallet verification code: ${code} (valid for 5 minutes)`
        : normalizedLang === 'ko'
          ? `코끼리은행 지갑 인증 코드: ${code} (5분간 유효)`
          : `🐘銀行ウォレット 認証コード: ${code}（5分間有効）`;

    const { hub, session } = await this.ensureConnection();
    await hub.invoke('UpdateContact', {
      id: targetUserId,
      ownerId: session.userId,
      contactStatus: 'Accepted',
      isAccepted: true,
    });
    await hub.invoke('SendMessage', {
      id: `MSG-${randomUUID()}`,
      ownerId: session.userId,
      recipientId: targetUserId,
      senderId: session.userId,
      messageType: 'Text',
      content: message,
      sendTime: new Date().toISOString(),
    });
  }
}
