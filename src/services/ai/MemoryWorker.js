const MemoryDB = require('../database/postgres/MemoryDB');
const ConversationDB = require('../database/postgres/ConversationDB');
const MemoryService = require('./MemoryService');
const CompactionService = require('./CompactionService');
const logger = require('../../utils/core/logger');
const {
  MEMORY_WORKER_POLL_INTERVAL_MS,
  MEMORY_WORKER_EXPIRE_INTERVAL_MS,
} = require('../../config/constants');

const JOB_TYPES = ['extract_memory', 'compact_chat', 'expire_memory', 'embed_memory', 'rebuild_summary'];

/** Background worker xử lý hàng đợi outbox `memory_jobs` qua `FOR UPDATE SKIP LOCKED`. */
class MemoryWorker {
  constructor() {
    this.pollTimer = null;
    this.expireTimer = null;
    this.activeDrain = null;
  }

  async executeJob(job) {
    switch (job.type) {
      case 'extract_memory': {
        const exchanges = Array.isArray(job.payload?.exchanges) && job.payload.exchanges.length
          ? job.payload.exchanges
          : [{
            userMessage: job.payload?.userMessage || '',
            aiResponse: job.payload?.aiResponse || '',
            messageId: job.payload?.messageId || null,
          }];
        await MemoryService.extractMemoryFromBatch(job.userId, exchanges, {
          chatId: job.chatId,
          explicit: Boolean(job.payload?.explicit),
          scopeType: job.payload?.scopeType,
          scopeId: job.payload?.scopeId,
        });
        return;
      }

      case 'compact_chat': {
        if (!job.chatId) return;
        await CompactionService.compactChat(job.chatId, {
          force: Boolean(job.payload?.force),
        });
        return;
      }

      case 'rebuild_summary': {
        if (!job.chatId) return;
        await CompactionService.compactChat(job.chatId, { force: true });
        return;
      }

      case 'expire_memory': {
        await MemoryDB.expireDueItems();
        await MemoryDB.cleanupFinishedJobs();
        return;
      }

      case 'embed_memory': {
        return;
      }

      default:
        logger.warn('memory_worker', `Unknown job type: ${job.type}`);
    }
  }

  async processNextJob() {
    const job = await MemoryDB.claimNextJob(JOB_TYPES);
    if (!job) return false;

    try {
      await this.executeJob(job);
      await MemoryDB.completeJob(job.id);
    } catch (error) {
      logger.warn('memory_worker', `Job ${job.type} (${job.id}) failed: ${error.message}`);
      await MemoryDB.failJob(job.id, error.message);
    }
    return true;
  }

  /** Chạy tối đa `maxJobs` job trong hàng đợi, gộp các lần gọi trùng vào `activeDrain`. */
  async drainOnce(maxJobs = 10) {
    if (this.activeDrain) {
      return this.activeDrain;
    }

    this.activeDrain = (async () => {
      let processed = 0;
      try {
        while (processed < maxJobs) {
          const worked = await this.processNextJob();
          if (!worked) break;
          processed++;
        }
      } catch (error) {
        logger.warn('memory_worker', `Worker drain error: ${error.message}`);
      } finally {
        this.activeDrain = null;
      }
      return processed;
    })();

    return this.activeDrain;
  }

  async runExpirationSweep() {
    try {
      const expired = await MemoryDB.expireDueItems();
      if (expired > 0) logger.info('memory_worker', `Expired ${expired} time-bounded memory items`);
      await MemoryDB.cleanupFinishedJobs();
    } catch (error) {
      logger.warn('memory_worker', `Expiration sweep failed: ${error.message}`);
    }
  }

  async start() {
    void ConversationDB.migrateAllLegacyConversations().catch(() => { });
    void this.runExpirationSweep();

    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => void this.drainOnce(5), MEMORY_WORKER_POLL_INTERVAL_MS);
      this.pollTimer.unref?.();
    }
    if (!this.expireTimer) {
      this.expireTimer = setInterval(() => void this.runExpirationSweep(), MEMORY_WORKER_EXPIRE_INTERVAL_MS);
      this.expireTimer.unref?.();
    }
  }

  stop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.expireTimer) clearInterval(this.expireTimer);
    this.pollTimer = null;
    this.expireTimer = null;
  }
}

module.exports = new MemoryWorker();
