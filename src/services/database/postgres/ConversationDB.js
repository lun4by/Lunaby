const db = require('./client');
const logger = require('../../../utils/core/logger');
const {
  MAX_CONVERSATION_LENGTH,
  MAX_CONVERSATION_AGE_MS,
  CONVERSATION_CLEANUP_INTERVAL_MS,
} = require('../../../config/constants');

const CHAT_ROLES = ['user', 'assistant'];
const APPEND_ATTEMPTS = 5;
/** Lost the race for a user's next message_index: safe to run the whole append again. */
const RETRYABLE_CODES = new Set(['23505', '40P01', '40001']); // unique_violation, deadlock, serialization failure
/** Namespace for this table's advisory locks (first key of pg_advisory_xact_lock). */
const APPEND_LOCK_NAMESPACE = 7301;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Chat history per user (`conversations`): one row per turn, keyed by
 * (user_id, message_index). Only user/assistant turns are stored; the system
 * prompt is built per request.
 */
class ConversationDB {
  constructor() {
    this.cleanupTimer = null;
    /** userId -> tail of that user's append queue in this process. */
    this.appendQueues = new Map();
  }

  /** Last `limit` turns, oldest first: [{ role, content, timestamp }]. */
  async getHistory(userId, limit = MAX_CONVERSATION_LENGTH) {
    try {
      const rows = await db.query(
        `SELECT role, content, created_at AS timestamp FROM conversations
         WHERE user_id = ? ORDER BY message_index DESC LIMIT ?`,
        [userId, limit]
      );
      return rows.map(({ role, content, timestamp }) => ({ role, content, timestamp: Number(timestamp) })).reverse();
    } catch (error) {
      logger.error('postgres', `Error getting conversation history for ${userId}:`, error);
      return [];
    }
  }

  /**
   * Append turns in order (usually the user message and the reply together),
   * then drop the oldest ones beyond the limit.
   */
  async append(userId, messages, keep = MAX_CONVERSATION_LENGTH) {
    const turns = messages.filter((message) => CHAT_ROLES.includes(message?.role) && typeof message.content === 'string');
    if (!turns.length) return false;

    // Appends for one user run one after another in this process, so they do
    // not each hold a pooled connection while waiting for the advisory lock.
    const previous = this.appendQueues.get(userId) || Promise.resolve();
    const run = previous.then(() => this.appendNow(userId, turns, keep));
    const tail = run.catch(() => { });
    this.appendQueues.set(userId, tail);
    void tail.then(() => {
      if (this.appendQueues.get(userId) === tail) this.appendQueues.delete(userId);
    });
    return run;
  }

  async appendNow(userId, turns, keep) {
    for (let attempt = 1; attempt <= APPEND_ATTEMPTS; attempt++) {
      try {
        await db.transaction(async (conn) => {
          // Per-user lock held until commit: appends for one user run one after another, across shards too.
          await conn.query('SELECT pg_advisory_xact_lock(?, hashtext(?))', [APPEND_LOCK_NAMESPACE, userId]);
          const [{ last }] = await conn.query(
            'SELECT MAX(message_index) AS last FROM conversations WHERE user_id = ?',
            [userId]
          );
          const start = last === null || last === undefined ? 0 : Number(last) + 1;
          const now = Date.now();

          await conn.batch(
            'INSERT INTO conversations (user_id, message_index, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
            turns.map((turn, offset) => [userId, start + offset, turn.role, turn.content, now])
          );

          const newest = start + turns.length - 1;
          await conn.query(
            'DELETE FROM conversations WHERE user_id = ? AND message_index <= ?',
            [userId, newest - keep]
          );
        });
        return true;
      } catch (error) {
        // Should not happen with the advisory lock; kept as a safety net.
        if (RETRYABLE_CODES.has(error?.code) && attempt < APPEND_ATTEMPTS) {
          await sleep(10 + Math.random() * 40 * attempt);
          continue;
        }
        logger.error('postgres', `Error appending conversation for ${userId}:`, error);
        return false;
      }
    }
    return false;
  }

  async clear(userId) {
    try {
      await db.query('DELETE FROM conversations WHERE user_id = ?', [userId]);
      return true;
    } catch (error) {
      logger.error('postgres', `Error clearing conversation for ${userId}:`, error);
      return false;
    }
  }

  /** Owner-only: drop every user's chat history. Long-term memories are kept. */
  async clearAll() {
    try {
      await db.query('DELETE FROM conversations');
      logger.info('postgres', 'Conversation history reset');
      return true;
    } catch (error) {
      logger.error('postgres', 'Error resetting conversation history:', error);
      return false;
    }
  }

  /** Remove turns older than the max conversation age. */
  async cleanupOld(maxAgeMs = MAX_CONVERSATION_AGE_MS) {
    try {
      const result = await db.query('DELETE FROM conversations WHERE created_at < ?', [Date.now() - maxAgeMs]);
      const deleted = Number(result?.affectedRows || 0);
      if (deleted) logger.info('postgres', `Cleaned up ${deleted} old conversation messages`);
      return deleted;
    } catch (error) {
      logger.error('postgres', 'Error cleaning up old conversations:', error);
      return 0;
    }
  }

  /** Clean up now, then every CONVERSATION_CLEANUP_INTERVAL_MS. Safe to call twice. */
  async startCleanup() {
    await this.cleanupOld();
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => void this.cleanupOld(), CONVERSATION_CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref?.();
  }

  stopCleanup() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
  }
}

module.exports = new ConversationDB();
