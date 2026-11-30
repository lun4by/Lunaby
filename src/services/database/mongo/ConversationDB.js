const mongo = require('./client');
const logger = require('../../../utils/core/logger');
const { MAX_CONVERSATION_LENGTH, MAX_CONVERSATION_AGE_MS, COLLECTIONS } = require('../../../config/constants');

const CHAT_ROLES = ['user', 'assistant'];

/**
 * Chat history per user: { userId, messageIndex, role, content, timestamp }.
 * Only user/assistant turns are stored; the system prompt is built per request.
 */
class ConversationDB {
  collection() {
    return mongo.collection(COLLECTIONS.CONVERSATIONS);
  }

  /** Last `limit` turns, oldest first. */
  async getHistory(userId, limit = MAX_CONVERSATION_LENGTH) {
    try {
      const rows = await this.collection()
        .find({ userId, role: { $in: CHAT_ROLES } }, { projection: { _id: 0, role: 1, content: 1, timestamp: 1 } })
        .sort({ messageIndex: -1 })
        .limit(limit)
        .toArray();
      return rows.reverse();
    } catch (error) {
      logger.error('mongodb', `Error getting conversation history for ${userId}:`, error);
      return [];
    }
  }

  /**
   * Append turns in order (usually the user message and the reply together),
   * then drop the oldest ones beyond the limit.
   */
  async append(userId, messages) {
    const turns = messages.filter((message) => CHAT_ROLES.includes(message?.role) && typeof message.content === 'string');
    if (!turns.length) return false;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const last = await this.collection().findOne(
          { userId },
          { sort: { messageIndex: -1 }, projection: { messageIndex: 1 } }
        );
        const start = last ? Number(last.messageIndex) + 1 : 0;
        const now = Date.now();

        await this.collection().insertMany(
          turns.map((turn, offset) => ({
            userId,
            messageIndex: start + offset,
            role: turn.role,
            content: turn.content,
            timestamp: now,
          })),
          { ordered: true }
        );

        await this.prune(userId);
        return true;
      } catch (error) {
        // Two requests from the same user picked the same index: retry with a fresh one.
        if (error.code === 11000) continue;
        logger.error('mongodb', `Error appending conversation for ${userId}:`, error);
        return false;
      }
    }

    logger.error('mongodb', `Failed to append conversation for ${userId} after retries`);
    return false;
  }

  async prune(userId, keep = MAX_CONVERSATION_LENGTH) {
    const boundary = await this.collection()
      .find({ userId }, { projection: { messageIndex: 1 } })
      .sort({ messageIndex: -1 })
      .skip(keep)
      .limit(1)
      .next();

    if (boundary) {
      await this.collection().deleteMany({ userId, messageIndex: { $lte: boundary.messageIndex } });
    }
  }

  async clear(userId) {
    try {
      await this.collection().deleteMany({ userId });
      return true;
    } catch (error) {
      logger.error('mongodb', `Error clearing conversation for ${userId}:`, error);
      return false;
    }
  }

  /** Remove turns older than the max conversation age. */
  async cleanupOld(maxAgeMs = MAX_CONVERSATION_AGE_MS) {
    try {
      const result = await this.collection().deleteMany({ timestamp: { $lt: Date.now() - maxAgeMs } });
      if (result.deletedCount) {
        logger.info('mongodb', `Cleaned up ${result.deletedCount} old conversation messages`);
      }
      return result.deletedCount;
    } catch (error) {
      logger.error('mongodb', 'Error cleaning up old conversations:', error);
      return 0;
    }
  }
}

module.exports = new ConversationDB();
