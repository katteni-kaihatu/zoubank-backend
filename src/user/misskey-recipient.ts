import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { RecipientTarget } from './recipient';

const productionOrigins = [
  'https://misskey.grid-space.io',
  'https://misskey.resonite.love',
];
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Identity = { id: string; resoniteUserId: string | null };

/** Resolve only through trusted first-party services; never create an account. */
export async function resolveMisskeyIdentity(
  target: Extract<RecipientTarget, { kind: 'misskey' }>,
  request: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Identity> {
  const development =
    env.LOCAL_DEV_MODE === '1' && env.NODE_ENV === 'development';
  const origins = [...productionOrigins];
  try {
    if (development) {
      const local = new URL(
        env.LOCAL_MISSKEY_ORIGIN ?? 'http://localhost:3210',
      );
      if (
        local.protocol !== 'http:' ||
        !loopback.has(local.hostname) ||
        local.username ||
        local.password ||
        local.pathname !== '/' ||
        local.search ||
        local.hash
      )
        throw new Error('Invalid local Misskey origin');
      origins.push(local.origin);
    }
    const origin = origins.find((value) => new URL(value).host === target.host);
    if (!origin)
      throw new BadRequestException(
        'このMisskeyサーバーはKokoAuthの連携対象ではありません',
      );
    const auth = new URL(
      env.AUTH_PUBLIC_KEY_URL ?? 'https://auth.resonite.love/api/publickey',
    );
    if (
      auth.username ||
      auth.password ||
      (auth.protocol !== 'https:' &&
        !(
          development &&
          auth.protocol === 'http:' &&
          loopback.has(auth.hostname)
        ))
    )
      throw new Error('Invalid Auth origin');
    const response = await request(new URL('/api/users/show', origin), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: target.username, host: null }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 404)
      throw new NotFoundException('Misskeyのユーザーが見つかりません');
    if (!response.ok) throw new Error('Misskey unavailable');
    const user = (await response.json()) as Record<string, unknown>;
    if (
      !user ||
      typeof user.id !== 'string' ||
      !/^[A-Za-z0-9]{1,32}$/.test(user.id) ||
      typeof user.username !== 'string' ||
      user.username.toLowerCase() !== target.username ||
      user.host !== null ||
      user.isSuspended === true ||
      user.isDeleted === true
    )
      throw new NotFoundException('Misskeyのユーザーを確認できません');
    const lookup = new URL('/api/user/search', auth.origin);
    lookup.search = new URLSearchParams({
      misskeyId: user.id,
      misskeyHost: origin,
    }).toString();
    const result = await request(lookup, {
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    if (!result.ok) throw new Error('Auth unavailable');
    const identity = (await result.json()) as {
      success?: unknown;
      data?: Record<string, unknown>;
    };
    if (identity.success === false)
      throw new NotFoundException('KokoAuthに連携された送金先が見つかりません');
    if (
      identity.success !== true ||
      !identity.data ||
      typeof identity.data.id !== 'string' ||
      !uuid.test(identity.data.id)
    )
      throw new Error('Invalid identity response');
    if (identity.data.registrationPending === true)
      throw new NotFoundException('KokoAuthの登録が完了していません');
    return {
      id: identity.data.id.toLowerCase(),
      resoniteUserId:
        typeof identity.data.resoniteUserId === 'string' &&
        /^U-[A-Za-z0-9_-]+$/.test(identity.data.resoniteUserId)
          ? identity.data.resoniteUserId
          : null,
    };
  } catch (error) {
    if (
      error instanceof BadRequestException ||
      error instanceof NotFoundException
    )
      throw error;
    throw new ServiceUnavailableException(
      'Misskeyの連携情報を確認できません。しばらくしてからお試しください',
    );
  }
}
