import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createClient, RedisClientType } from 'redis';

type MemoryEntry = {
  value: string;
  expiresAt: number;
};

const MAX_MEMORY_ENTRIES = 10_000;

@Injectable()
export class WalletStoreService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WalletStoreService.name);
  private readonly memory = new Map<string, MemoryEntry>();
  private client: RedisClientType | null = null;
  private redisConfigured = false;
  private ready = false;

  onModuleInit() {
    const url = process.env.REDIS_URL;
    if (!url) {
      this.redisConfigured = false;
      this.logger.warn(
        'REDIS_URL is not set; using in-memory store for Resonite wallet sessions',
      );
      return;
    }

    this.redisConfigured = true;
    const client = createClient({ url }) as RedisClientType;
    client.on('error', (error) => {
      this.ready = false;
      this.logger.error(
        `Redis client error: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    client.on('end', () => {
      this.ready = false;
    });
    client.on('ready', () => {
      this.ready = true;
    });
    this.client = client;

    // Do not await connect() in onModuleInit so Redis outages never block app.listen().
    void client.connect().catch((error) => {
      this.ready = false;
      this.logger.error(
        `Initial Redis connect failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  async onModuleDestroy() {
    if (this.client) {
      await this.client.quit().catch(() => {});
      this.client = null;
      this.ready = false;
    }
  }

  private sweepMemory() {
    const now = Date.now();
    for (const [key, entry] of this.memory) {
      if (entry.expiresAt <= now) this.memory.delete(key);
    }
  }

  private getRedisOrFail(): RedisClientType | null {
    if (!this.redisConfigured) return null;
    if (!this.client || !this.ready) {
      throw new ServiceUnavailableException(
        'Wallet session store is temporarily unavailable',
      );
    }
    return this.client;
  }

  private putMemory(key: string, value: string, ttlSeconds: number) {
    this.sweepMemory();
    if (!this.memory.has(key) && this.memory.size >= MAX_MEMORY_ENTRIES) {
      throw new ServiceUnavailableException('Wallet store capacity exceeded');
    }
    this.memory.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async setJson(
    key: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<void> {
    const raw = JSON.stringify(value);
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const redis = this.getRedisOrFail();
    if (redis) {
      await redis.set(key, raw, { EX: ttl });
      return;
    }
    this.putMemory(key, raw, ttl);
  }

  async setIfAbsent(
    key: string,
    value: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const redis = this.getRedisOrFail();
    if (redis) {
      const result = await redis.set(key, value, { NX: true, EX: ttl });
      return result === 'OK';
    }
    this.sweepMemory();
    if (this.memory.has(key)) return false;
    this.putMemory(key, value, ttl);
    return true;
  }

  async incrementWithTtl(key: string, ttlSeconds: number): Promise<number> {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const redis = this.getRedisOrFail();
    if (redis) {
      const count = await redis.eval(
        "local v = redis.call('INCR', KEYS[1]); if v == 1 or redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1])) end; return v",
        { keys: [key], arguments: [String(ttl)] },
      );
      return Number(count);
    }
    this.sweepMemory();
    const existing = this.memory.get(key);
    if (!existing) {
      this.putMemory(key, '1', ttl);
      return 1;
    }
    const next = Number(existing.value) + 1;
    this.memory.set(key, { value: String(next), expiresAt: existing.expiresAt });
    return next;
  }

  async getJson<T>(
    key: string,
  ): Promise<{ value: T; ttlSeconds: number } | null> {
    const redis = this.getRedisOrFail();
    if (redis) {
      const [raw, ttl] = await Promise.all([redis.get(key), redis.ttl(key)]);
      if (raw === null) return null;
      return {
        value: JSON.parse(raw) as T,
        ttlSeconds: ttl > 0 ? ttl : 0,
      };
    }
    this.sweepMemory();
    const entry = this.memory.get(key);
    if (!entry) return null;
    const ttlSeconds = Math.max(
      0,
      Math.ceil((entry.expiresAt - Date.now()) / 1000),
    );
    return { value: JSON.parse(entry.value) as T, ttlSeconds };
  }

  async consumeJson<T>(key: string): Promise<T | null> {
    const redis = this.getRedisOrFail();
    if (redis) {
      const raw = await redis.getDel(key);
      if (raw === null) return null;
      return JSON.parse(raw) as T;
    }
    this.sweepMemory();
    const entry = this.memory.get(key);
    if (!entry) return null;
    this.memory.delete(key);
    return JSON.parse(entry.value) as T;
  }

  async delete(key: string): Promise<void> {
    const redis = this.getRedisOrFail();
    if (redis) {
      await redis.del(key);
      return;
    }
    this.memory.delete(key);
  }
}
