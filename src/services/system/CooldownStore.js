const logger = require('../../utils/core/logger');

/**
 * Kho khóa cooldown ngắn hạn dùng chung giữa các shard.
 *
 * Mỗi shard chạy trong một process riêng. Khi cấu hình REDIS_URL, khóa cooldown
 * nằm trên Redis; khi không cấu hình hoặc Redis lỗi/ngắt kết nối, bot tự dùng
 * bộ nhớ trong process để hoạt động bình thường không phụ thuộc Redis.
 *
 * - acquire(key, ttlMs): lấy khóa nguyên tử; trả false nếu khóa vẫn còn hiệu lực.
 * - ttl(key):            số mili-giây còn lại đến khi hết hạn, 0 nếu không bị khóa.
 * - set(key, ttlMs):     đặt (hoặc đặt lại) thời gian khóa.
 *
 * Các hàm không bao giờ reject: lỗi Redis sẽ rơi về bộ nhớ cục bộ.
 */

const REDIS_COMMAND_TIMEOUT_MS = 1000;
const REDIS_CONNECT_TIMEOUT_MS = 5000;
const REDIS_ERROR_LOG_INTERVAL_MS = 60000;
const DEFAULT_MAX_MEMORY_ENTRIES = 50000;
const MEMORY_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

class MemoryCooldowns {
  constructor({ maxEntries = DEFAULT_MAX_MEMORY_ENTRIES } = {}) {
    this.maxEntries = maxEntries;
    // Map key -> thời điểm hết hạn cooldown, tránh tạo timer riêng cho từng key.
    this.entries = new Map();
  }

  acquire(key, ttlMs, now = Date.now()) {
    if (ttlMs <= 0) return true;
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
    if (ttlMs <= 0) {
      this.entries.delete(key);
      return;
    }
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      this.sweep(now);
      // Nếu vẫn đầy key còn hạn, xóa phần tử cũ nhất theo thứ tự chèn của Map.
      if (this.entries.size >= this.maxEntries) {
        this.entries.delete(this.entries.keys().next().value);
      }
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

function defaultCreateRedisClient(options) {
  // Nạp lazy để không tốn chi phí tải package redis khi không cấu hình REDIS_URL.
  const { createClient } = require('redis');
  return createClient(options);
}

class CooldownStore {
  /**
   * @param {object}   options
   * @param {string}   [options.url]               URL redis:// hoặc rediss://; rỗng = chỉ dùng bộ nhớ
   * @param {string}   [options.keyPrefix]         tiền tố cho mọi key trên Redis
   * @param {Function} [options.createRedisClient] hàm tạo client Redis (dùng cho test)
   * @param {number}   [options.maxMemoryEntries]  số key tối đa lưu trong bộ nhớ cục bộ
   */
  constructor({ url = '', keyPrefix = 'lunaby:', createRedisClient = defaultCreateRedisClient, maxMemoryEntries } = {}) {
    this.url = String(url || '').trim();
    this.keyPrefix = keyPrefix;
    this.createRedisClient = createRedisClient;
    this.memory = new MemoryCooldowns({ maxEntries: maxMemoryEntries });
    this.client = null;
    this.lastErrorLogAt = 0;

    this.sweepTimer = setInterval(() => this.memory.sweep(), MEMORY_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  /** True khi cooldown đang được đồng bộ qua Redis. */
  get shared() {
    return Boolean(this.client?.isReady);
  }

  /**
   * Kết nối Redis nếu có REDIS_URL. Không ném lỗi và không chặn startup quá
   * REDIS_CONNECT_TIMEOUT_MS; nếu chưa kết nối được sẽ dùng bộ nhớ và tự reconnect nền.
   */
  async init() {
    if (!this.url || this.client) return this.shared;

    let client;
    try {
      client = this.createRedisClient({
        url: this.url,
        // Tắt offline queue để lệnh fail ngay khi mất kết nối và fallback về bộ nhớ.
        disableOfflineQueue: true,
        socket: {
          connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
          reconnectStrategy: (retries) => Math.min(retries * 200, 5000),
        },
      });
    } catch (error) {
      this.logRedisError(error);
      return false;
    }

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
    // Chỉ gọi quit() khi kết nối còn sẵn sàng để tránh treo chờ phản hồi.
    if (client.isReady) {
      try {
        await withTimeout(client.quit(), REDIS_COMMAND_TIMEOUT_MS);
        return;
      } catch {
        // Rơi xuống đóng cưỡng bức bên dưới.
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

  async acquire(key, ttlMs) {
    if (ttlMs <= 0) return true;
    // Giữ hiệu lực cooldown cục bộ đã khởi tạo trước khi Redis kết nối hoặc trước khi Redis mất kết nối.
    if (this.memory.ttl(key) > 0) return false;

    if (this.shared) {
      try {
        const result = await withTimeout(
          this.client.set(this.keyPrefix + key, '1', { NX: true, PX: ttlMs }),
          REDIS_COMMAND_TIMEOUT_MS,
        );
        if (result !== 'OK') return false;
        this.memory.set(key, ttlMs);
        return true;
      } catch (error) {
        this.logRedisError(error);
      }
    }
    return this.memory.acquire(key, ttlMs);
  }

  async ttl(key) {
    const localMs = this.memory.ttl(key);
    if (this.shared) {
      try {
        const redisMs = await withTimeout(
          this.client.pTTL(this.keyPrefix + key),
          REDIS_COMMAND_TIMEOUT_MS,
        );
        return Math.max(redisMs > 0 ? redisMs : 0, localMs);
      } catch (error) {
        this.logRedisError(error);
      }
    }
    return localMs;
  }

  async set(key, ttlMs) {
    if (ttlMs <= 0) {
      this.memory.set(key, 0);
      return;
    }
    this.memory.set(key, ttlMs);
    if (this.shared) {
      try {
        await withTimeout(
          this.client.set(this.keyPrefix + key, '1', { PX: ttlMs }),
          REDIS_COMMAND_TIMEOUT_MS,
        );
      } catch (error) {
        this.logRedisError(error);
      }
    }
  }
}

module.exports = new CooldownStore({
  url: process.env.REDIS_URL,
  keyPrefix: process.env.REDIS_KEY_PREFIX || 'lunaby:',
});
module.exports.CooldownStore = CooldownStore;
module.exports.MemoryCooldowns = MemoryCooldowns;
