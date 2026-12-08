import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { inputObject } from './account-access';

export type WalletProfile = {
  displayName: string | null;
  avatarDataUrl: string | null;
};
type Subject = { type: 'kokoauth' | 'resonite'; id: string };
type Cached = { profile: WalletProfile | null; expires: number };

@Injectable()
export class WalletProfileService {
  private readonly cache = new Map<string, Cached>();
  private configuration = '';
  private retryAfter = 0;
  constructor(private readonly db: PrismaService) {}

  accountIds(value: unknown): string[] {
    const body = inputObject(value, ['accountIds']);
    const ids = body.accountIds;
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 50 ||
      ids.some(
        (id) =>
          typeof id !== 'string' ||
          !id ||
          id.length > 128 ||
          /[\p{Cc}\p{Cf}]/u.test(id),
      ) ||
      new Set(ids).size !== ids.length
    )
      throw new BadRequestException('Invalid wallet list');
    return ids as string[];
  }

  async forAccount(actorId: string, accountId: string, value: unknown) {
    const alias = await this.db.userAlias.findUnique({
      where: { key: `wallet:${actorId}` },
      select: { userId: true },
    });
    const actor = await this.db.user.findUnique({
      where: { id: alias?.userId ?? actorId },
      select: { id: true, ownerId: true },
    });
    if (!actor) throw new NotFoundException('Account not found');
    const ownerId = actor.ownerId ?? actor.id;
    const owned = await this.db.user.findFirst({
      where: { id: accountId, OR: [{ id: ownerId }, { ownerId }] },
      select: { id: true },
    });
    if (!owned) throw new NotFoundException('Account not owned');
    const ids = this.accountIds(value);
    const transfers = await this.db.transaction.findMany({
      where: {
        OR: [
          { senderUserId: accountId, recipientUserId: { in: ids } },
          { recipientUserId: accountId, senderUserId: { in: ids } },
        ],
      },
      select: { senderUserId: true, recipientUserId: true },
      distinct: ['senderUserId', 'recipientUserId'],
    });
    const allowed = new Set([
      accountId,
      ...transfers
        .flatMap((row) => [row.senderUserId, row.recipientUserId])
        .filter(Boolean),
    ]);
    if (ids.some((id) => !allowed.has(id)))
      throw new ForbiddenException('Wallet is not a counterparty');
    return this.lookupWallets(ids);
  }

  async lookupWallets(ids: string[]) {
    const profiles: Record<string, WalletProfile | null> = Object.fromEntries(
      ids.map((id) => [id, null]),
    );
    const token = process.env.KOKOAUTH_PROFILE_KEY;
    const endpoint =
      process.env.KOKOAUTH_PROFILE_URL ??
      'https://auth.resonite.love/api/profiles/lookup';
    const configuration = `${endpoint}\n${token ?? ''}`;
    if (configuration !== this.configuration) {
      this.cache.clear();
      this.retryAfter = 0;
      this.configuration = configuration;
    }
    if (!token || Date.now() < this.retryAfter)
      return { profiles, available: false };
    const wallets = await this.db.user.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        ownerId: true,
        authUserId: true,
        resoniteUserId: true,
      },
    });
    const owners = await this.db.user.findMany({
      where: {
        id: { in: wallets.map((wallet) => wallet.ownerId ?? wallet.id) },
      },
      select: { id: true, authUserId: true, resoniteUserId: true },
    });
    const subjects = new Map<string, Subject>();
    const walletSubjects = new Map<string, string>();
    for (const wallet of wallets) {
      const owner = owners.find(
        (candidate) => candidate.id === (wallet.ownerId ?? wallet.id),
      );
      const subject: Subject | null = owner?.authUserId
        ? { type: 'kokoauth', id: owner.authUserId }
        : owner?.resoniteUserId?.startsWith('U-')
          ? { type: 'resonite', id: owner.resoniteUserId }
          : null;
      if (!subject) continue;
      const key = JSON.stringify(subject);
      subjects.set(key, subject);
      walletSubjects.set(wallet.id, key);
    }
    const missing = [...subjects.entries()].filter(
      ([key]) => (this.cache.get(key)?.expires ?? 0) <= Date.now(),
    );
    if (missing.length) {
      try {
        const url = new URL(endpoint);
        if (
          url.username ||
          url.password ||
          url.hash ||
          (url.protocol !== 'https:' &&
            !(
              url.protocol === 'http:' &&
              ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
            ))
        )
          throw new Error('Invalid profile endpoint');
        const response = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            subjects: missing.map(([, subject]) => subject),
          }),
          signal: AbortSignal.timeout(2500),
        });
        if (!response.ok || !response.body)
          throw new Error('Profile service unavailable');
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          while (true) {
            const next = await reader.read();
            if (next.done) break;
            bytes += next.value.length;
            if (bytes > 6 * 1024 * 1024)
              throw new Error('Profile response too large');
            chunks.push(next.value);
          }
        } finally {
          await reader.cancel();
        }
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          profiles?: unknown;
        };
        if (
          !Array.isArray(result.profiles) ||
          result.profiles.length !== missing.length
        )
          throw new Error('Invalid profiles');
        const parsed = result.profiles.map(
          (profile: unknown): WalletProfile | null => {
            if (profile === null) return null;
            if (!profile || typeof profile !== 'object')
              throw new Error('Invalid profile');
            const { displayName, avatarDataUrl } = profile as WalletProfile;
            if (
              displayName !== null &&
              (typeof displayName !== 'string' || [...displayName].length > 100)
            )
              throw new Error('Invalid profile name');
            if (
              avatarDataUrl !== null &&
              (typeof avatarDataUrl !== 'string' ||
                avatarDataUrl.length > 102400 ||
                !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]*={0,2}$/.test(
                  avatarDataUrl,
                ))
            )
              throw new Error('Invalid profile avatar');
            return { displayName, avatarDataUrl };
          },
        );
        missing.forEach(([key], index) => {
          this.cache.delete(key);
          this.cache.set(key, {
            profile: parsed[index],
            expires: Date.now() + 30000,
          });
        });
        while (this.cache.size > 256)
          this.cache.delete(this.cache.keys().next().value!);
      } catch {
        this.retryAfter = Date.now() + 5000;
        return { profiles, available: false };
      }
    }
    for (const [walletId, key] of walletSubjects)
      profiles[walletId] = this.cache.get(key)?.profile ?? null;
    return { profiles, available: true };
  }
}
