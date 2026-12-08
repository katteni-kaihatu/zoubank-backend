import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { AccountApiKey } from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { UserService } from './user.service';
import { inputObject, textField } from './account-access';

export type KeyScope = 'account:read' | 'transfer:write';
export const keyMetadata = (key: AccountApiKey) => ({
  id: key.id,
  accountId: key.accountId,
  name: key.name,
  prefix: key.prefix,
  scopes: key.scopes,
  createdAt: key.createdAt,
  expiresAt: key.expiresAt,
  revokedAt: key.revokedAt,
  lastUsedAt: key.lastUsedAt,
});

@Injectable()
export class ApiKeyService {
  constructor(
    private readonly db: PrismaService,
    private readonly users: UserService,
  ) {}

  async list(actorId: string, accountId: string) {
    const account = await this.users.getOwnedAccount(actorId, accountId);
    return (
      await this.db.accountApiKey.findMany({
        where: { accountId: account.id },
        orderBy: { createdAt: 'desc' },
      })
    ).map(keyMetadata);
  }

  async create(actorId: string, accountId: string, value: unknown) {
    const body = inputObject(value, ['name', 'scopes', 'expiresAt']);
    const name = textField(body.name, 80);
    if (
      !Array.isArray(body.scopes) ||
      body.scopes.length < 1 ||
      body.scopes.length > 2 ||
      new Set(body.scopes).size !== body.scopes.length ||
      body.scopes.some(
        (scope) => !['account:read', 'transfer:write'].includes(scope),
      )
    )
      throw new BadRequestException('Invalid scopes');
    const scopes = body.scopes as KeyScope[];
    let expiresAt: Date | null = null;
    if (body.expiresAt !== undefined && body.expiresAt !== null) {
      if (typeof body.expiresAt !== 'string')
        throw new BadRequestException('Invalid expiry');
      expiresAt = new Date(body.expiresAt);
      if (
        !Number.isFinite(expiresAt.getTime()) ||
        expiresAt.getTime() <= Date.now()
      )
        throw new BadRequestException('Expiry must be in the future');
    }
    const ownerId = await this.users.ownerFor(actorId);
    const secret = `zbk_${randomBytes(32).toString('base64url')}`;
    const key = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${accountId} FOR UPDATE`;
      const account = await tx.user.findUnique({ where: { id: accountId } });
      if (!account || (account.id !== ownerId && account.ownerId !== ownerId))
        throw new NotFoundException('Account not owned');
      const count = await tx.accountApiKey.count({
        where: {
          accountId,
          revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
      });
      if (count >= 20)
        throw new ConflictException('この口座の有効なAPIキーは20個までです');
      return tx.accountApiKey.create({
        data: {
          accountId,
          name,
          scopes,
          expiresAt,
          tokenHash: createHash('sha256').update(secret).digest('hex'),
          prefix: secret.slice(0, 12),
        },
      });
    });
    return { ...keyMetadata(key), secret };
  }

  async revoke(actorId: string, accountId: string, keyId: string) {
    await this.users.getOwnedAccount(actorId, accountId);
    const key = await this.db.accountApiKey.findFirst({
      where: { id: keyId, accountId },
    });
    if (!key) throw new NotFoundException('Key not found');
    await this.db.accountApiKey.updateMany({
      where: { id: keyId, accountId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return keyMetadata(
      await this.db.accountApiKey.findUniqueOrThrow({ where: { id: keyId } }),
    );
  }

  async authenticate(header: string | undefined, scope: KeyScope) {
    const match = /^Bearer (zbk_[A-Za-z0-9_-]{43})$/.exec(header ?? '');
    if (!match) throw new UnauthorizedException('Invalid API key');
    const key = await this.db.accountApiKey.findUnique({
      where: { tokenHash: createHash('sha256').update(match[1]).digest('hex') },
      include: { account: true },
    });
    if (
      !key ||
      key.revokedAt ||
      (key.expiresAt && key.expiresAt.getTime() <= Date.now())
    )
      throw new UnauthorizedException('Invalid API key');
    if (!key.scopes.includes(scope))
      throw new ForbiddenException('APIキーの権限が不足しています');
    await this.db.accountApiKey.updateMany({
      where: {
        id: key.id,
        OR: [
          { lastUsedAt: null },
          { lastUsedAt: { lt: new Date(Date.now() - 300000) } },
        ],
      },
      data: { lastUsedAt: new Date() },
    });
    return { keyId: key.id, account: key.account };
  }

  async readAccount(
    header: string | undefined,
    id?: string,
    includeHistory = true,
  ) {
    const { account } = await this.authenticate(header, 'account:read');
    if (id !== undefined && id !== account.id)
      throw new NotFoundException('Account not found');
    return this.users.getUserById(account.id, includeHistory);
  }
}
