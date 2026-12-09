import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { ProxyService } from '../proxy/proxy.service';
import { TransactionService } from '../transaction/transaction.service';
import { UserService } from '../user/user.service';
import { ResoniteBotService } from './resonite-bot.service';
import { WalletStoreService } from './wallet-store.service';

const DEFAULT_WALLET_TOKEN_TTL_SECONDS = 3 * 60 * 60; // 3 hours
const AUTH_CHALLENGE_TTL_SECONDS = 5 * 60; // 5 minutes
const AUTH_RESOLVED_TTL_SECONDS = 3 * 60; // 3 minutes for client poll
const AUTH_APPROVE_MAX_TRIES = 5;
const AUTH_START_USER_HOURLY_LIMIT = 20;
const AUTH_START_GLOBAL_HOURLY_LIMIT = 1000;
const OTP_TTL_SECONDS = 5 * 60; // 5 minutes
const OTP_COOLDOWN_SECONDS = 60;
const OTP_MAX_TRIES = 5;
const OTP_USER_HOURLY_LIMIT = 5;
const OTP_GLOBAL_HOURLY_LIMIT = 300;
const IDEMPOTENCY_TTL_SECONDS = 10 * 60;
const RESONITE_USER_ID_RE = /^U-[A-Za-z0-9_-]{1,126}$/;
const TOKEN_PREFIX = 'zbw_';
const CHALLENGE_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

type BrowserLoginEntry =
  | {
      status: 'pending';
      expectedResoniteUserId: string;
      pollSecretHash: string;
      confirmCodeHash: string;
    }
  | {
      status: 'authenticated';
      expectedResoniteUserId: string;
      actorId: string;
      pollSecretHash: string;
    };

type OtpChallengeEntry = {
  resoniteUserId: string;
  codeHash: string;
};

type WalletSessionEntry = {
  actorId: string;
  resoniteUserId: string;
  issuedAt: number;
};

type IdempotencyEntry =
  | { state: 'pending' }
  | {
      state: 'done';
      result: { transactionId: number; accountId: string; balance: string };
    };

export type WalletAccountDto = {
  id: string;
  accountName: string;
  branchName: string;
  accountNumber: string;
  balance: string;
  isMain: boolean;
  canTransfer: boolean;
};

const partySelect = {
  id: true,
  accountName: true,
  displayName: true,
  branchName: true,
  accountNumber: true,
  resoniteUserId: true,
} as const;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hmacHex(secret: string, salt: string, value: string): string {
  return createHmac('sha256', secret)
    .update(`${salt}:${value}`)
    .digest('hex');
}

function safeHexEqual(expectedHex: string, actualHex: string): boolean {
  const actualBuf = Buffer.from(actualHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

function formatTokyoDateTime(date: Date): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(date).map((part) => [part.type, part.value]),
  );
  return `${parts.year}/${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}

@Injectable()
export class ResoniteWalletService {
  private readonly fallbackHmacSecret = randomBytes(32).toString('hex');

  constructor(
    private readonly store: WalletStoreService,
    private readonly bot: ResoniteBotService,
    private readonly userService: UserService,
    private readonly transactionService: TransactionService,
    private readonly prisma: PrismaService,
    private readonly proxyService: ProxyService,
  ) {}

  private getHmacSecret(): string {
    return process.env.SESSION_SECRET || this.fallbackHmacSecret;
  }

  getTokenTtlSeconds(): number {
    const raw = Number(process.env.RESONITE_WALLET_TOKEN_TTL_SECONDS);
    if (Number.isInteger(raw) && raw >= 60 && raw <= 86400) return raw;
    return DEFAULT_WALLET_TOKEN_TTL_SECONDS;
  }

  getPublicOrigin(): string {
    return (
      process.env.APP_AUDIENCE?.replace(/\/$/, '') ||
      'https://zoubank.resonite.love'
    );
  }

  getConfig() {
    return {
      botEnabled: this.bot.isConfigured(),
      botUserId: this.bot.getBotUserId(),
      tokenTtlSeconds: this.getTokenTtlSeconds(),
    };
  }

  private loginKey(loginId: string): string {
    return `zoubank:rwallet:login:${loginId}`;
  }

  private loginTriesKey(loginId: string): string {
    return `zoubank:rwallet:login-tries:${loginId}`;
  }

  private otpKey(challengeId: string): string {
    return `zoubank:rwallet:otp:${challengeId}`;
  }

  private otpTriesKey(challengeId: string): string {
    return `zoubank:rwallet:otp-tries:${challengeId}`;
  }

  private otpCooldownKey(resoniteUserId: string): string {
    return `zoubank:rwallet:otp-cd:${resoniteUserId}`;
  }

  private otpUserHourlyKey(resoniteUserId: string): string {
    return `zoubank:rwallet:otp-hr:${resoniteUserId}`;
  }

  private otpGlobalHourlyKey(): string {
    return 'zoubank:rwallet:otp-hr:global';
  }

  private tokenKey(tokenHash: string): string {
    return `zoubank:rwallet:token:${tokenHash}`;
  }

  private idempotencyKey(actorId: string, key: string): string {
    return `zoubank:rwallet:idem:${actorId}:${sha256Hex(key)}`;
  }

  private validateResoniteUserId(value: unknown): string {
    if (typeof value !== 'string') {
      throw new BadRequestException('resoniteUserId is required');
    }
    const trimmed = value.trim();
    if (!RESONITE_USER_ID_RE.test(trimmed)) {
      throw new BadRequestException('Invalid resoniteUserId');
    }
    return trimmed;
  }

  private validateChallengeId(value: unknown, field = 'challengeId'): string {
    if (typeof value !== 'string' || !CHALLENGE_ID_RE.test(value)) {
      throw new BadRequestException(`Invalid ${field}`);
    }
    return value;
  }

  private validateLang(value: unknown): string {
    if (typeof value !== 'string') return 'ja';
    const short = value.trim().slice(0, 2).toLowerCase();
    return ['ja', 'en', 'ko'].includes(short) ? short : 'ja';
  }

  private mapAccount(
    account: {
      id: string;
      accountName: string;
      branchName: string;
      accountNumber: string;
      balance: Prisma.Decimal | string | number;
      ownerId: string | null;
      role: string;
    },
    ownerId: string,
  ): WalletAccountDto {
    const balance =
      typeof account.balance === 'object' &&
      account.balance !== null &&
      'toFixed' in account.balance
        ? account.balance.toFixed()
        : String(account.balance);
    return {
      id: account.id,
      accountName: account.accountName,
      branchName: account.branchName,
      accountNumber: account.accountNumber,
      balance,
      isMain: account.id === ownerId,
      canTransfer: account.role === 'USER',
    };
  }

  private async loadAccountsPayload(actorId: string, accountId?: string) {
    const ownerId = await this.userService.ownerFor(actorId);
    const list = await this.userService.listAccounts(actorId);
    const accounts = list.map((item) => this.mapAccount(item, ownerId));
    const selected = accountId
      ? accounts.find((item) => item.id === accountId)
      : accounts[0];
    if (!selected) {
      throw new NotFoundException('Account not found');
    }
    return { account: selected, accounts };
  }

  private async issueWalletSession(
    actorId: string,
    resoniteUserId: string,
  ): Promise<{
    token: string;
    expiresIn: number;
    account: WalletAccountDto;
    accounts: WalletAccountDto[];
  }> {
    // Load accounts before storing token so errors never leave orphaned tokens.
    const { account, accounts } = await this.loadAccountsPayload(actorId);
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const expiresIn = this.getTokenTtlSeconds();
    const entry: WalletSessionEntry = {
      actorId,
      resoniteUserId,
      issuedAt: Date.now(),
    };
    await this.store.setJson(this.tokenKey(sha256Hex(token)), entry, expiresIn);
    return { token, expiresIn, account, accounts };
  }

  private async authenticateToken(token: unknown): Promise<{
    session: WalletSessionEntry;
    ttlSeconds: number;
    tokenHash: string;
  }> {
    if (
      typeof token !== 'string' ||
      !token.startsWith(TOKEN_PREFIX) ||
      token.length < 24 ||
      token.length > 128
    ) {
      throw new UnauthorizedException('Invalid or expired wallet token');
    }
    const tokenHash = sha256Hex(token);
    const stored = await this.store.getJson<WalletSessionEntry>(
      this.tokenKey(tokenHash),
    );
    if (!stored) {
      throw new UnauthorizedException('Invalid or expired wallet token');
    }
    return {
      session: stored.value,
      ttlSeconds: stored.ttlSeconds,
      tokenHash,
    };
  }

  // =========================================================================
  // Method A: Same-Origin Web Confirmation (with 4-digit confirmCode)
  // =========================================================================

  async startBrowserAuth(body: Record<string, unknown>) {
    const resoniteUserId = this.validateResoniteUserId(body?.resoniteUserId);
    const [userHourly, globalHourly] = await Promise.all([
      this.store.incrementWithTtl(
        `zoubank:rwallet:auth-hr:${resoniteUserId}`,
        3600,
      ),
      this.store.incrementWithTtl('zoubank:rwallet:auth-hr:global', 3600),
    ]);
    if (
      userHourly > AUTH_START_USER_HOURLY_LIMIT ||
      globalHourly > AUTH_START_GLOBAL_HOURLY_LIMIT
    ) {
      throw new HttpException(
        'ログイン開始回数の上限に達しました。時間をおいてお試しください。',
        429,
      );
    }

    const loginId = randomBytes(24).toString('base64url');
    const pollSecret = randomBytes(24).toString('base64url');
    const confirmCode = String(randomInt(10_000)).padStart(4, '0');

    const entry: BrowserLoginEntry = {
      status: 'pending',
      expectedResoniteUserId: resoniteUserId,
      pollSecretHash: sha256Hex(pollSecret),
      confirmCodeHash: hmacHex(this.getHmacSecret(), loginId, confirmCode),
    };
    await this.store.setJson(
      this.loginKey(loginId),
      entry,
      AUTH_CHALLENGE_TTL_SECONDS,
    );

    const authUrl = `${this.getPublicOrigin()}/wallet-confirm?loginId=${encodeURIComponent(loginId)}`;

    return {
      loginId,
      pollSecret,
      confirmCode,
      authUrl,
      expiresIn: AUTH_CHALLENGE_TTL_SECONDS,
    };
  }

  async getBrowserAuthInfo(sessionUserId: string | undefined, loginId: string) {
    if (!sessionUserId) {
      throw new UnauthorizedException('ログインしてください');
    }
    this.validateChallengeId(loginId, 'loginId');
    const stored = await this.store.getJson<BrowserLoginEntry>(
      this.loginKey(loginId),
    );
    if (!stored || stored.value.status !== 'pending') {
      throw new NotFoundException(
        '認証リクエストが見つからないか、期限切れです',
      );
    }
    const user = await this.userService.getUserById(sessionUserId, false);
    if (!user) {
      throw new UnauthorizedException('ログインしてください');
    }
    return {
      loginId,
      expectedResoniteUserId: stored.value.expectedResoniteUserId,
      matchesCurrentUser:
        user.resoniteUserId === stored.value.expectedResoniteUserId,
      expiresIn: stored.ttlSeconds,
      tokenTtlSeconds: this.getTokenTtlSeconds(),
    };
  }

  async approveBrowserAuth(
    sessionUserId: string | undefined,
    body: Record<string, unknown>,
  ) {
    if (!sessionUserId) {
      throw new UnauthorizedException('ログインしてください');
    }
    const loginId = this.validateChallengeId(body?.loginId, 'loginId');
    const rawCode =
      typeof body?.confirmCode === 'string' ? body.confirmCode.trim() : '';
    if (!/^\d{4}$/.test(rawCode)) {
      throw new BadRequestException('確認コードは4桁の数字で入力してください');
    }

    const stored = await this.store.getJson<BrowserLoginEntry>(
      this.loginKey(loginId),
    );
    if (!stored || stored.value.status !== 'pending') {
      throw new NotFoundException(
        '認証リクエストが見つからないか、期限切れです',
      );
    }

    const user = await this.userService.getUserById(sessionUserId, false);
    if (!user) {
      throw new UnauthorizedException('ログインしてください');
    }
    if (user.resoniteUserId !== stored.value.expectedResoniteUserId) {
      throw new ForbiddenException(
        'ログイン中の🐘銀行アカウントとResoniteユーザーが一致しません',
      );
    }

    // Atomic try counter prevents parallel brute-forcing of the 4-digit code.
    const tries = await this.store.incrementWithTtl(
      this.loginTriesKey(loginId),
      AUTH_CHALLENGE_TTL_SECONDS,
    );
    if (tries > AUTH_APPROVE_MAX_TRIES) {
      await Promise.all([
        this.store.delete(this.loginKey(loginId)),
        this.store.delete(this.loginTriesKey(loginId)),
      ]);
      throw new UnauthorizedException(
        '確認コードの試行回数を超えました。最初からやり直してください',
      );
    }

    const expectedHash = stored.value.confirmCodeHash;
    const actualHash = hmacHex(this.getHmacSecret(), loginId, rawCode);
    if (!safeHexEqual(expectedHash, actualHash)) {
      if (tries >= AUTH_APPROVE_MAX_TRIES) {
        await Promise.all([
          this.store.delete(this.loginKey(loginId)),
          this.store.delete(this.loginTriesKey(loginId)),
        ]);
      }
      throw new BadRequestException('確認コードが一致しません');
    }

    // Compute ownerId before updating loginKey so no empty gap exists for concurrent polls.
    const ownerId = await this.userService.ownerFor(user.id);
    const latest = await this.store.getJson<BrowserLoginEntry>(
      this.loginKey(loginId),
    );
    if (!latest || latest.value.status !== 'pending') {
      throw new NotFoundException(
        '認証リクエストが見つからないか、期限切れです',
      );
    }
    await this.store.setJson(
      this.loginKey(loginId),
      {
        status: 'authenticated',
        expectedResoniteUserId: latest.value.expectedResoniteUserId,
        actorId: ownerId,
        pollSecretHash: latest.value.pollSecretHash,
      } satisfies BrowserLoginEntry,
      AUTH_RESOLVED_TTL_SECONDS,
    );
    await this.store.delete(this.loginTriesKey(loginId));

    return { ok: true };
  }

  async pollBrowserAuth(body: Record<string, unknown>): Promise<
    | { status: 'pending' }
    | { status: 'expired' }
    | {
        status: 'authenticated';
        token: string;
        expiresIn: number;
        account: WalletAccountDto;
        accounts: WalletAccountDto[];
      }
  > {
    const loginId = this.validateChallengeId(body?.loginId, 'loginId');
    const pollSecret = body?.pollSecret;
    if (typeof pollSecret !== 'string' || !pollSecret) {
      throw new BadRequestException('pollSecret is required');
    }

    const stored = await this.store.getJson<BrowserLoginEntry>(
      this.loginKey(loginId),
    );
    if (!stored) {
      return { status: 'expired' };
    }
    if (!safeHexEqual(stored.value.pollSecretHash, sha256Hex(pollSecret))) {
      throw new UnauthorizedException('Invalid pollSecret');
    }

    if (stored.value.status === 'pending') {
      return { status: 'pending' };
    }

    const consumed = await this.store.consumeJson<BrowserLoginEntry>(
      this.loginKey(loginId),
    );
    if (!consumed || consumed.status !== 'authenticated') {
      return { status: 'expired' };
    }

    const issued = await this.issueWalletSession(
      consumed.actorId,
      consumed.expectedResoniteUserId,
    );
    return {
      status: 'authenticated',
      ...issued,
    };
  }

  // =========================================================================
  // Method B: Direct Resonite Bot OTP
  // =========================================================================

  async requestOtp(body: Record<string, unknown>) {
    if (!this.bot.isConfigured()) {
      throw new ServiceUnavailableException(
        'Resonite Bot OTP is not configured',
      );
    }
    const resoniteUserId = this.validateResoniteUserId(body?.resoniteUserId);
    const lang = this.validateLang(body?.lang);

    // Per-user cooldown first so repeated requests for any ID are throttled.
    const cooldownOk = await this.store.setIfAbsent(
      this.otpCooldownKey(resoniteUserId),
      '1',
      OTP_COOLDOWN_SECONDS,
    );
    if (!cooldownOk) {
      throw new HttpException(
        'OTP送信の間隔が短すぎます。しばらく待ってください。',
        429,
      );
    }

    // Verify target Resonite user exists before charging the global hourly budget.
    const remoteUser = (await Promise.race([
      this.proxyService.getUserInfoById(resoniteUserId).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
    ])) as { id?: string } | null;
    if (!remoteUser || remoteUser.id !== resoniteUserId) {
      throw new NotFoundException('Resoniteユーザーが見つかりません');
    }

    const [userHourly, globalHourly] = await Promise.all([
      this.store.incrementWithTtl(this.otpUserHourlyKey(resoniteUserId), 3600),
      this.store.incrementWithTtl(this.otpGlobalHourlyKey(), 3600),
    ]);
    if (
      userHourly > OTP_USER_HOURLY_LIMIT ||
      globalHourly > OTP_GLOBAL_HOURLY_LIMIT
    ) {
      throw new HttpException(
        'OTP送信回数の上限に達しました。時間をおいてお試しください。',
        429,
      );
    }

    const challengeId = randomBytes(24).toString('base64url');
    const code = String(randomInt(1_000_000)).padStart(6, '0');

    const entry: OtpChallengeEntry = {
      resoniteUserId,
      codeHash: hmacHex(this.getHmacSecret(), challengeId, code),
    };
    await this.store.setJson(this.otpKey(challengeId), entry, OTP_TTL_SECONDS);

    try {
      await this.bot.sendOtpMessage(resoniteUserId, code, lang);
    } catch (error) {
      // Keep cooldown active so failures cannot trigger login/DM storms.
      await this.store.delete(this.otpKey(challengeId));
      throw error;
    }

    return {
      challengeId,
      expiresIn: OTP_TTL_SECONDS,
      botUserId: this.bot.getBotUserId(),
    };
  }

  async verifyOtp(body: Record<string, unknown>) {
    const challengeId = this.validateChallengeId(
      body?.challengeId,
      'challengeId',
    );
    const resoniteUserId = this.validateResoniteUserId(body?.resoniteUserId);
    const rawOtp = typeof body?.otp === 'string' ? body.otp.trim() : '';
    if (!/^\d{6}$/.test(rawOtp)) {
      throw new BadRequestException('OTPは6桁の数字で入力してください');
    }

    const stored = await this.store.getJson<OtpChallengeEntry>(
      this.otpKey(challengeId),
    );
    if (!stored || stored.value.resoniteUserId !== resoniteUserId) {
      throw new UnauthorizedException('OTPが無効か、有効期限が切れています');
    }

    // Atomic try counter: never writes back stale challenge entries on race.
    const tries = await this.store.incrementWithTtl(
      this.otpTriesKey(challengeId),
      OTP_TTL_SECONDS,
    );
    if (tries > OTP_MAX_TRIES) {
      await Promise.all([
        this.store.delete(this.otpKey(challengeId)),
        this.store.delete(this.otpTriesKey(challengeId)),
      ]);
      throw new UnauthorizedException(
        'OTPの試行回数を超えました。再送してください',
      );
    }

    const actualHash = hmacHex(this.getHmacSecret(), challengeId, rawOtp);
    if (!safeHexEqual(stored.value.codeHash, actualHash)) {
      if (tries >= OTP_MAX_TRIES) {
        await Promise.all([
          this.store.delete(this.otpKey(challengeId)),
          this.store.delete(this.otpTriesKey(challengeId)),
        ]);
      }
      throw new UnauthorizedException('OTPが違います');
    }

    // Atomic single-use consume prevents concurrent double redemption.
    const consumed = await this.store.consumeJson<OtpChallengeEntry>(
      this.otpKey(challengeId),
    );
    await this.store.delete(this.otpTriesKey(challengeId));
    if (!consumed || consumed.resoniteUserId !== resoniteUserId) {
      throw new UnauthorizedException('OTPが無効か、有効期限が切れています');
    }

    const user =
      await this.userService.upsertUserByResoniteUserId(resoniteUserId);
    return this.issueWalletSession(user.id, resoniteUserId);
  }

  // =========================================================================
  // Authenticated Wallet Operations (3-hour token in JSON body)
  // =========================================================================

  async getSummary(body: Record<string, unknown>) {
    const { session, ttlSeconds } = await this.authenticateToken(body?.token);
    const accountId =
      typeof body?.accountId === 'string' && body.accountId.trim()
        ? body.accountId.trim()
        : undefined;
    const { account, accounts } = await this.loadAccountsPayload(
      session.actorId,
      accountId,
    );
    return {
      expiresIn: ttlSeconds,
      resoniteUserId: session.resoniteUserId,
      account,
      accounts,
    };
  }

  async getTransactions(body: Record<string, unknown>) {
    const { session } = await this.authenticateToken(body?.token);
    const accountId =
      typeof body?.accountId === 'string' && body.accountId.trim()
        ? body.accountId.trim()
        : await this.userService.ownerFor(session.actorId);

    const rawPage = body?.page === undefined ? 1 : Number(body.page);
    const rawLimit = body?.limit === undefined ? 5 : Number(body.limit);
    if (!Number.isInteger(rawPage) || rawPage < 1 || rawPage > 1000) {
      throw new BadRequestException('Invalid page');
    }
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 20) {
      throw new BadRequestException('Invalid limit');
    }

    const account = await this.userService.getOwnedAccount(
      session.actorId,
      accountId,
      false,
    );
    const where = {
      OR: [{ senderUserId: account.id }, { recipientUserId: account.id }],
    };

    const [total, rows] = await Promise.all([
      this.prisma.transaction.count({ where }),
      this.prisma.transaction.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (rawPage - 1) * rawLimit,
        take: rawLimit,
        select: {
          id: true,
          amount: true,
          createdAt: true,
          senderUserId: true,
          recipientUserId: true,
          externalData: true,
          sender: { select: partySelect },
          recipient: { select: partySelect },
        },
      }),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / rawLimit));
    const items = rows.map((row) => {
      const isSender = row.senderUserId === account.id;
      const peer = isSender ? row.recipient : row.sender;
      const counterpart =
        peer?.accountName ??
        peer?.displayName ??
        peer?.resoniteUserId ??
        (peer ? `${peer.branchName} / ${peer.accountNumber}` : '不明');
      const counterpartAddress = peer
        ? `${peer.branchName} / ${peer.accountNumber}`
        : '';
      const ext =
        row.externalData &&
        typeof row.externalData === 'object' &&
        !Array.isArray(row.externalData)
          ? (row.externalData as Record<string, unknown>)
          : {};
      const memo = typeof ext.memo === 'string' ? ext.memo : '';
      return {
        id: row.id,
        isSender,
        amount: row.amount.toFixed(),
        counterpart,
        counterpartAddress,
        memo,
        date: formatTokyoDateTime(row.createdAt),
      };
    });

    const displayText =
      items.length === 0
        ? '取引履歴はありません'
        : items
            .map((it) => {
              const dir = it.isSender ? '送金 -' : '受取 +';
              const arrow = it.isSender ? '→' : '←';
              const cleanMemo = it.memo.replace(/[\r\n]+/g, ' ').trim();
              const memoLine = cleanMemo ? `\n  メモ: ${cleanMemo}` : '';
              return `${it.date}  ${dir}${it.amount} 🐘\n  ${arrow} ${it.counterpart}${memoLine}`;
            })
            .join('\n──────────\n');

    return {
      accountId: account.id,
      page: rawPage,
      limit: rawLimit,
      total,
      totalPages,
      displayText,
      items,
    };
  }

  async transfer(body: Record<string, unknown>) {
    const { session } = await this.authenticateToken(body?.token);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('Invalid transfer');
    }

    let idemKey: string | null = null;
    if (body.idempotencyKey !== undefined) {
      if (
        typeof body.idempotencyKey !== 'string' ||
        !IDEMPOTENCY_KEY_RE.test(body.idempotencyKey)
      ) {
        throw new BadRequestException('Invalid idempotencyKey');
      }
      idemKey = this.idempotencyKey(session.actorId, body.idempotencyKey);
      const locked = await this.store.setIfAbsent(
        idemKey,
        JSON.stringify({ state: 'pending' } satisfies IdempotencyEntry),
        IDEMPOTENCY_TTL_SECONDS,
      );
      if (!locked) {
        const existing = await this.store.getJson<IdempotencyEntry>(idemKey);
        if (existing?.value.state === 'done') {
          return existing.value.result;
        }
        throw new ConflictException('同じ送金リクエストを処理中です');
      }
    }

    let committed = false;
    try {
      const ownerId = await this.userService.ownerFor(session.actorId);
      const senderAccountId =
        typeof body.senderAccountId === 'string' && body.senderAccountId.trim()
          ? body.senderAccountId.trim()
          : ownerId;

      const source = await this.userService.getOwnedAccount(
        session.actorId,
        senderAccountId,
        false,
      );
      if (source.role !== 'USER') {
        throw new ForbiddenException(
          'この口座はResoniteウォレットから送金できません',
        );
      }

      if (typeof body.amount !== 'string' && typeof body.amount !== 'number') {
        throw new BadRequestException('金額は0より大きい数値にしてください');
      }
      let amount: Prisma.Decimal;
      try {
        if (
          typeof body.amount === 'string' &&
          !/^\d+(?:\.\d+)?$/.test(body.amount.trim())
        ) {
          throw new Error('Invalid amount');
        }
        const normalizedAmount =
          typeof body.amount === 'string' ? body.amount.trim() : body.amount;
        amount = new Prisma.Decimal(normalizedAmount);
        if (
          !amount.isFinite() ||
          !amount.greaterThan(0) ||
          !/^\d{1,35}(?:\.\d{1,30})?$/.test(amount.toFixed())
        ) {
          throw new Error('Invalid amount');
        }
      } catch {
        throw new BadRequestException('金額は0より大きい数値にしてください');
      }

      if (body.memo !== undefined && typeof body.memo !== 'string') {
        throw new BadRequestException('Invalid memo');
      }
      const memo = typeof body.memo === 'string' ? body.memo.trim() : '';
      if (memo.length > 200) {
        throw new BadRequestException('メモは200文字以内で入力してください');
      }

      const rawRecipient = body.recipient;
      if (typeof rawRecipient !== 'string' || !rawRecipient.trim()) {
        throw new BadRequestException('送金先を入力してください');
      }
      const recipientText = rawRecipient.trim();

      let destination: { id: string };
      try {
        destination = await this.userService.resolveAccount({
          recipient: recipientText,
        });
      } catch (error) {
        if (
          !(error instanceof NotFoundException) ||
          !RESONITE_USER_ID_RE.test(recipientText)
        ) {
          throw error;
        }
        destination = await this.userService.createUser({
          resoniteUserId: recipientText,
        });
      }

      if (source.id === destination.id) {
        throw new BadRequestException('同じ口座には送金できません');
      }

      const tx = await this.transactionService.createTransaction(
        { id: source.id, role: 'USER' },
        { id: destination.id, role: 'USER' },
        amount,
        {
          memo,
          customData: { via: 'resonite-wallet' },
        } as Prisma.InputJsonValue,
        {
          id: ownerId,
          role: 'USER',
          allowOwnedAccounts: true,
        },
      );
      committed = true;

      let updatedBalance = '';
      try {
        const updated = await this.userService.getOwnedAccount(
          session.actorId,
          source.id,
          false,
        );
        updatedBalance =
          typeof updated.balance === 'object' &&
          updated.balance !== null &&
          'toFixed' in updated.balance
            ? updated.balance.toFixed()
            : String(updated.balance);
      } catch {
        // Best-effort balance refresh; transfer already committed.
      }

      const result = {
        transactionId: tx.id,
        accountId: source.id,
        balance: updatedBalance,
      };
      if (idemKey) {
        await this.store
          .setJson(
            idemKey,
            { state: 'done', result } satisfies IdempotencyEntry,
            IDEMPOTENCY_TTL_SECONDS,
          )
          .catch(() => {});
      }
      return result;
    } catch (error) {
      if (idemKey && !committed) {
        await this.store.delete(idemKey).catch(() => {});
      }
      throw error;
    }
  }

  async logout(body: Record<string, unknown>) {
    const token = body?.token;
    if (
      typeof token === 'string' &&
      token.startsWith(TOKEN_PREFIX) &&
      token.length >= 24 &&
      token.length <= 128
    ) {
      await this.store.delete(this.tokenKey(sha256Hex(token)));
    }
    return { ok: true };
  }
}
