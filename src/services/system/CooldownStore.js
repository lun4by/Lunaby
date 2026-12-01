const { createClient } = require('redis');
const logger = require('../../utils/core/logger');

/**
 * Short-lived "cooldown" keys shared by every shard.
 *
 * The bot runs one process per shard, and a user in guilds on different shards
 * would otherwise get a separate cooldown on each. With REDIS_URL set the keys
 * live in Redis; without it, or while Redis is down, they live in this
 * process's memory (the previous behavior), so the bot never depends on Redis.
 *
 * - acquire(key, ttlMs): atomically take the key; false while it is still held.
 * - ttl(key):            milliseconds until the key expires, 0 when it is free.
 * - set(key, ttlMs):     (re)start the key unconditionally.
 *
 * None of them reject: Redis errors fall back to memory.
 */

const REDIS_COMMAND_TIMEOUT_MS = 1000;
const REDIS_CONNECT_TIMEOUT_MS = 5000;
const REDIS_ERROR_LOG_INTERVAL_MS = 60000;
const DEFAULT_MAX_MEMORY_ENTRIES = 50000;
const MEMORY_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

class MemoryCooldowns {
  constructor({ maxEntries = DEFAULT_MAX_MEMORY_ENTRIES } = {}) {
    this.maxEntries = maxEntries;
    // key -> time the cooldown ends. One map instead of a timer per key.
    this.entries = new Map();
  }

  acquire(key, ttlMs, now = Date.now()) {
    if (this.ttl(key, now) > 0) return false;
    this.set(key, ttlMs, now);
    return true;
  }

  ttl(key, now = Date.now()) {
    const until = this.entries.get(key);
    if (until === undefined) return 0;
    if (until <= now) {
      this.entries.delete(key);
      return 0;
    }
    return until - now;
  }

  set(key, ttlMs, now = Date.now()) {
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      this.sweep(now);
      // Still full of live cooldowns: drop the oldest one (Map keeps insertion order).
      if (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    }
    this.entries.set(key, now + ttlMs);
  }

  sweep(now = Date.now()) {
    for (const [key, until] of this.entries) {
      if (until <= now) this.entries.delete(key);
    }
  }
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Redis command timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class CooldownStore {
  /**
   * @param {object}   options
   * @param {string}   [options.url]          redis:// or rediss:// URL; empty = memory only
   * @param {string}   [options.keyPrefix]    prepended to every Redis key
   * @param {Function} [options.createRedisClient] injectable for tests
   */
  constructor({ url = '', keyPrefix = 'lunaby:', createRedisClient = createClient, maxMemoryEntries } = {}) {
    this.url = String(url || '').trim();
    this.keyPrefix = keyPrefix;
    this.createRedisClient = createRedisClient;
    this.memory = new MemoryCooldowns({ maxEntries: maxMemoryEntries });
    this.client = null;
    this.lastErrorLogAt = 0;

    this.sweepTimer = setInterval(() => this.memory.sweep(), MEMORY_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  /** True while cooldowns are really shared through Redis. */
  get shared() {
    return Boolean(this.client?.isReady);
  }

  /**
   * Connect to Redis when a URL is configured. Never throws and never waits
   * longer than the connect timeout: until Redis is up, memory is used, and the
   * client keeps reconnecting in the background.
   */
  async init() {
    if (!this.url || this.client) return this.shared;

    const client = this.createRedisClient({
      url: this.url,
      // Fail commands right away while disconnected instead of queueing them.
      disableOfflineQueue: true,
      socket: {
        connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
        reconnectStrategy: (retries) => Math.min(retries * 200, 5000),
      },
    });
    client.on('error', (error) => this.logRedisError(error));
    client.on('ready', () => logger.info('redis', 'Redis connected: cooldowns are shared between shards'));
    client.on('end', () => logger.warn('redis', 'Redis connection closed: using per-shard memory'));
    this.client = client;

    const connecting = client.connect();
    connecting.catch((error) => this.logRedisError(error));
    try {
      await withTimeout(connecting, REDIS_CONNECT_TIMEOUT_MS);
    } catch {
      logger.warn('redis', 'Redis is not reachable yet: using per-shard memory until it connects');
    }
    return this.shared;
  }

  async close() {
    clearInterval(this.sweepTimer);
    const client = this.client;
    this.client = null;
    if (!client) return;
    // quit() waits for a reply that never comes when the connection is already gone.
    if (client.isReady) {
      try {
        await withTimeout(client.quit(), REDIS_COMMAND_TIMEOUT_MS);
        return;
      } catch {
        // fall through to a hard close
      }
    }
    client.destroy?.();
  }

  logRedisError(error) {
    const now = Date.now();
    if (now - this.lastErrorLogAt < REDIS_ERROR_LOG_INTERVAL_MS) return;
    this.lastErrorLogAt = now;
    logger.warn('redis', `Redis error, falling back to per-shard memory: ${error?.message || error}`);
  }

  /** Run `viaRedis(client, redisKey)` when Redis is up; otherwise (or on error) `viaMemory()`. */
  async #run(key, viaRedis, viaMemory) {
    if (this.shared) {
      try {
        return await withTimeout(viaRedis(this.client, this.keyPrefix + key), REDIS_COMMAND_TIMEOUT_MS);
      } catch (error) {
        this.logRedisError(error);
      }
    }
    return viaMemory();
  }

  acquire(key, ttlMs) {
    return this.#run(
      key,
      async (client, redisKey) => (await client.set(redisKey, '1', { NX: true, PX: ttlMs })) === 'OK',
      () => this.memory.acquire(key, ttlMs),
    );
  }

  ttl(key) {
    return this.#run(
      key,
      async (client, redisKey) => {
        const ms = await client.pTTL(redisKey);
        return ms > 0 ? ms : 0;
      },
      () => this.memory.ttl(key),
    );
  }

  async set(key, ttlMs) {
    await this.#run(
      key,
      (client, redisKey) => client.set(redisKey, '1', { PX: ttlMs }),
      () => this.memory.set(key, ttlMs),
    );
  }
}

module.exports = new CooldownStore({
  url: process.env.REDIS_URL,
  keyPrefix: process.env.REDIS_KEY_PREFIX || 'lunaby:',
});
module.exports.CooldownStore = CooldownStore;
module.exports.MemoryCooldowns = MemoryCooldowns;
