import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, User } from '@prisma/client';
import { randomInt, createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { mergeAuthWallets } from './account-merge';
import { parseRecipient, RecipientTarget } from './recipient';
import { resolveMisskeyIdentity } from './misskey-recipient';
import {
  initialAccountName,
  normalizeName,
  normalizeNumber,
  parseAccountFields,
} from './account-fields';

const historyInclude = {
  incomingTransfers: {
    include: { sender: true, recipient: true },
    orderBy: { createdAt: 'desc' as const },
  },
  outgoingTransfers: {
    include: { sender: true, recipient: true },
    orderBy: { createdAt: 'desc' as const },
  },
};
type HistoryRow = Prisma.TransactionGetPayload<{
  include: { sender: true; recipient: true };
}>;
type Wallet = User & {
  incomingTransfers?: HistoryRow[];
  outgoingTransfers?: HistoryRow[];
};
function publicFields<T extends User>(user: T) {
  const result = { ...user };
  delete (result as Partial<User>).APITokenHash;
  return {
    ...result,
    accountName:
      user.accountName ??
      user.displayName ??
      user.resoniteUserId ??
      `口座 ${user.accountNumber}`,
  };
}
function safeWallet(user: Wallet) {
  const transaction = (row: HistoryRow) => ({
    ...row,
    sender: row.sender ? publicFields(row.sender) : null,
    recipient: row.recipient ? publicFields(row.recipient) : null,
  });
  return {
    ...publicFields(user),
    incomingTransfers: user.incomingTransfers?.map(transaction),
    outgoingTransfers: user.outgoingTransfers?.map(transaction),
  };
}
function addressConflict(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  )
    throw new ConflictException('この支店名と口座番号はすでに使われています');
  throw error;
}

@Injectable()
export class UserService {
  logger = new Logger(this.constructor.name);
  constructor(private readonly prismaService: PrismaService) {
    if (process.env.ADMIN_API_TOKEN) {
      const token = process.env.ADMIN_API_TOKEN;
      void this.prismaService.user
        .upsert({
          where: { id: 'ADMIN' },
          update: {},
          create: {
            id: 'ADMIN',
            resoniteUserId: 'ADMIN',
            accountName: '管理口座',
            accountNumber: '00000000',
            branchName: '本店',
            role: 'ADMIN',
            balance: 0,
            APITokenHash: createHash('sha256').update(token).digest('hex'),
          },
        })
        .catch((error) => this.logger.error(error.message));
    }
  }

  async getUserById(id: string | null, includeHistory = true) {
    const alias = id
      ? await this.prismaService.userAlias.findUnique({
          where: { key: `wallet:${id}` },
        })
      : null;
    const user = await this.prismaService.user.findUnique({
      where: { id: alias?.userId ?? id ?? '' },
      include: includeHistory ? historyInclude : undefined,
    });
    return user ? safeWallet(user) : null;
  }
  async getUserByResoniteUserId(resoniteUserId: string | null) {
    if (!resoniteUserId) return null;
    const user = await this.prismaService.user.findUnique({
      where: { resoniteUserId },
      include: historyInclude,
    });
    return user ? safeWallet(user) : null;
  }
  async getUserByAuthId(authUserId: string) {
    const alias = await this.prismaService.userAlias.findUnique({
      where: { key: `auth:${authUserId}` },
    });
    const user = await this.prismaService.user.findUnique({
      where: alias ? { id: alias.userId } : { authUserId },
    });
    return user ? safeWallet(user) : null;
  }
  async upsertUserByAuthIdentity(
    authUserId: string,
    resoniteUserId: string | null,
    displayName: string | null,
    aliases: string[] = [],
  ) {
    const user = await mergeAuthWallets(
      this.prismaService,
      { id: authUserId, aliases, resoniteUserId, displayName },
      true,
    );
    return safeWallet(user!);
  }
  async reconcileAuthIdentity(
    authUserId: string,
    aliases: string[],
    resoniteUserId: string | null,
    displayName: string | null,
  ) {
    const user = await mergeAuthWallets(
      this.prismaService,
      { id: authUserId, aliases, resoniteUserId, displayName },
      false,
    );
    return user ? safeWallet(user) : null;
  }
  async getUserByUnknownId(id: string) {
    return id.startsWith('U-')
      ? this.getUserByResoniteUserId(id)
      : this.getUserById(id);
  }

  private async createWallet(
    data: Omit<Prisma.UserUncheckedCreateInput, 'accountNumber'> & {
      accountNumber?: string;
    },
  ) {
    for (let attempt = 0; ; attempt++) {
      try {
        const user = await this.prismaService.user.create({
          data: {
            ...data,
            accountNumber:
              data.accountNumber ?? randomInt(1000000, 10000000).toString(),
          },
          include: historyInclude,
        });
        return safeWallet(user);
      } catch (error) {
        if (
          !data.accountNumber &&
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002' &&
          attempt < 4
        )
          continue;
        return addressConflict(error);
      }
    }
  }
  async createUser(data: Pick<User, 'resoniteUserId'>) {
    return this.createWallet({
      resoniteUserId: data.resoniteUserId,
      accountName: initialAccountName(data.resoniteUserId),
      branchName: '本店',
      role: 'USER',
      balance: 0,
    });
  }
  async upsertUserByResoniteUserId(resoniteUserId: string | null) {
    if (!resoniteUserId)
      throw new BadRequestException('Resonite ID is required');
    const current = await this.getUserByResoniteUserId(resoniteUserId);
    return current ?? this.createUser({ resoniteUserId });
  }
  async ownerFor(actorId: string) {
    const user = await this.getUserById(actorId, false);
    if (!user) throw new NotFoundException('Account not found');
    return user.ownerId ?? user.id;
  }
  async listAccounts(actorId: string) {
    const ownerId = await this.ownerFor(actorId);
    const rows = await this.prismaService.user.findMany({
      where: { OR: [{ id: ownerId }, { ownerId }] },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows
      .sort((a, b) => Number(b.id === ownerId) - Number(a.id === ownerId))
      .map(safeWallet);
  }
  async getOwnedAccount(actorId: string, id: string, includeHistory = true) {
    const ownerId = await this.ownerFor(actorId);
    const user = await this.getUserById(id, includeHistory);
    if (!user || (user.id !== ownerId && user.ownerId !== ownerId))
      throw new NotFoundException('Account not found');
    return user;
  }
  async createOwnedAccount(actorId: string, body: unknown) {
    const fields = parseAccountFields(body, true);
    const ownerId = await this.ownerFor(actorId);
    return this.createWallet({
      ownerId,
      accountName: fields.accountName!,
      branchName: fields.branchName!,
      accountNumber: fields.accountNumber,
      role: 'USER',
      balance: 0,
    });
  }
  async updateOwnedAccount(actorId: string, id: string, body: unknown) {
    const fields = parseAccountFields(body);
    const user = await this.getOwnedAccount(actorId, id);
    try {
      return safeWallet(
        await this.prismaService.user.update({
          where: { id: user.id },
          data: fields,
        }),
      );
    } catch (error) {
      return addressConflict(error);
    }
  }
  async updateUser(id: string, data: unknown) {
    return this.updateOwnedAccount(id, id, data);
  }
  async resolveAccount(query: Record<string, unknown>) {
    const keys = Object.keys(query);
    if (
      keys.some(
        (key) =>
          !['recipient', 'id', 'branchName', 'accountNumber'].includes(key),
      )
    )
      throw new BadRequestException('Invalid recipient');
    let target: RecipientTarget;
    if ('recipient' in query) {
      if (keys.length !== 1)
        throw new BadRequestException('送金先を1つ指定してください');
      target = parseRecipient(query.recipient);
    } else if ('id' in query) {
      if (
        keys.length !== 1 ||
        typeof query.id !== 'string' ||
        !query.id ||
        query.id.length > 2048
      )
        throw new BadRequestException('Invalid recipient');
      target = parseRecipient(query.id);
    } else {
      const branchName = normalizeName(query.branchName, '支店名');
      const accountNumber = normalizeNumber(query.accountNumber);
      target = { kind: 'address', branchName, accountNumber };
    }
    let user: User | Awaited<ReturnType<UserService['getUserById']>>;
    if (target.kind === 'address')
      user = await this.prismaService.user.findUnique({
        where: {
          branchName_accountNumber: {
            branchName: target.branchName,
            accountNumber: target.accountNumber,
          },
        },
      });
    else if (target.kind === 'misskey') {
      const identity = await resolveMisskeyIdentity(target);
      user = await this.getUserByAuthId(identity.id);
      if (!user && identity.resoniteUserId)
        user = await this.getUserByResoniteUserId(identity.resoniteUserId);
    } else if (target.kind === 'kokoauth')
      user = await this.getUserByAuthId(target.id);
    else if (target.kind === 'resonite')
      user = await this.getUserByResoniteUserId(target.id);
    else user = await this.getUserById(target.id);
    if (!user) throw new NotFoundException('送金先の口座が見つかりません');
    if (
      (target.kind === 'kokoauth' ||
        target.kind === 'resonite' ||
        target.kind === 'misskey') &&
      user.ownerId
    ) {
      user = await this.getUserById(user.ownerId);
      if (!user) throw new NotFoundException('メイン口座が見つかりません');
    }
    return {
      id: user.id,
      accountName:
        user.accountName ??
        user.displayName ??
        user.resoniteUserId ??
        `口座 ${user.accountNumber}`,
      branchName: user.branchName,
      accountNumber: user.accountNumber,
      matchedBy: target.kind,
      isMainAccount: user.ownerId === null,
    };
  }
  findUserByAPITokenHash(APITokenHash: string) {
    return this.prismaService.user.findFirst({ where: { APITokenHash } });
  }
  async createUserAdmin(
    data: Partial<User> &
      Pick<User, 'resoniteUserId' | 'branchName' | 'accountNumber'>,
  ) {
    return this.createWallet({
      ...data,
      branchName: normalizeName(data.branchName, '支店名'),
      accountName: data.accountName
        ? normalizeName(data.accountName)
        : initialAccountName(data.resoniteUserId),
      accountNumber: normalizeNumber(data.accountNumber),
    });
  }
}
