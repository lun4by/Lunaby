const crypto = require('node:crypto');
const db = require('./client');
const TokenBudget = require('../../ai/TokenBudget');
const logger = require('../../../utils/core/logger');
const {
  MESSAGE_RETENTION_DAYS,
  CONVERSATION_CLEANUP_INTERVAL_MS,
  RECENT_HISTORY_FETCH_LIMIT,
  DEFAULT_SCOPE_TYPE,
} = require('../../../config/constants');

const CHAT_ROLES = new Set(['user', 'assistant', 'tool']);
const APPEND_LOCK_NAMESPACE = 7301;
const COMPACT_LOCK_NAMESPACE = 7302;

function toTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function mapChat(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    title: row.title || null,
    parentChatId: row.parent_chat_id || null,
    contextMode: row.context_mode || null,
    summary: row.summary || null,
    summaryUntilMessageId: row.summary_until_message_id !== null && row.summary_until_message_id !== undefined
      ? Number(row.summary_until_message_id)
      : null,
    summaryVersion: Number(row.summary_version || 0),
    archivedAt: row.archived_at ? toTimestampMs(row.archived_at) : null,
    createdAt: toTimestampMs(row.created_at),
    updatedAt: toTimestampMs(row.updated_at),
  };
}

function mapMessage(row) {
  return {
    id: Number(row.id),
    chatId: row.chat_id,
    userId: row.user_id,
    role: row.role,
    content: row.content,
    tokenCount: row.token_count !== null && row.token_count !== undefined
      ? Number(row.token_count)
      : TokenBudget.estimateTokens(row.content),
    source: row.source || 'discord',
    guildId: row.guild_id || null,
    channelId: row.channel_id || null,
    timestamp: toTimestampMs(row.created_at),
  };
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function mapSummary(row) {
  return {
    id: row.id,
    chatId: row.chat_id,
    fromMessageId: Number(row.from_message_id),
    toMessageId: Number(row.to_message_id),
    level: Number(row.level || 1),
    summary: row.summary,
    decisions: parseJsonArray(row.decisions),
    openTasks: parseJsonArray(row.open_tasks),
    entities: parseJsonArray(row.entities),
    facts: parseJsonArray(row.facts),
    unresolvedQuestions: parseJsonArray(row.unresolved_questions),
    tokenCount: row.token_count !== null && row.token_count !== undefined ? Number(row.token_count) : null,
    model: row.model || null,
    createdAt: toTimestampMs(row.created_at),
  };
}

/**
 * Repository lưu trữ chat và message (`chats`, `messages`, `conversation_summaries`).
 * Mỗi user có một `main` chat đồng bộ qua mọi server và hỗ trợ di trú lười từ `conversations`.
 */
class ConversationDB {
  constructor() {
    this.cleanupTimer = null;
    this.appendQueues = new Map();
  }

  /** Đảm bảo `main` chat tồn tại cho user và tự động migrate bảng `conversations` cũ một lần. */
  async ensureMainChat(userId, runner = db) {
    const [existing] = await runner.query(
      `SELECT * FROM chats
       WHERE user_id = ? AND kind = 'main' AND archived_at IS NULL
       LIMIT 1`,
      [userId]
    );
    if (existing) {
      await this.migrateLegacyUserIfNeeded(userId, existing.id, runner);
      return mapChat(existing);
    }

    const chatId = crypto.randomUUID();
    await runner.query(
      `INSERT INTO chats (id, user_id, kind, scope_type, scope_id)
       VALUES (?, ?, 'main', ?, ?)
       ON CONFLICT (user_id) WHERE kind = 'main' AND archived_at IS NULL DO NOTHING`,
      [chatId, userId, DEFAULT_SCOPE_TYPE, userId]
    );

    const [created] = await runner.query(
      `SELECT * FROM chats
       WHERE user_id = ? AND kind = 'main' AND archived_at IS NULL
       LIMIT 1`,
      [userId]
    );
    if (created) {
      await this.migrateLegacyUserIfNeeded(userId, created.id, runner);
      return mapChat(created);
    }
    return null;
  }

  async migrateLegacyUserIfNeeded(userId, chatId, runner = db) {
    try {
      const [msgCount] = await runner.query(
        'SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? LIMIT 1',
        [chatId]
      );
      if (Number(msgCount?.n || 0) > 0) return 0;

      const legacyRows = await runner.query(
        `SELECT role, content, created_at FROM conversations
         WHERE user_id = ? ORDER BY message_index ASC`,
        [userId]
      );
      if (!legacyRows.length) return 0;

      const paramsList = legacyRows
        .filter((row) => CHAT_ROLES.has(row.role) && typeof row.content === 'string')
        .map((row) => [
          chatId,
          userId,
          row.role,
          row.content,
          TokenBudget.estimateTokens(row.content),
          'legacy-migration',
          new Date(Number(row.created_at) || Date.now()),
        ]);

      if (!paramsList.length) return 0;

      const insertSql = `INSERT INTO messages (chat_id, user_id, role, content, token_count, source, created_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?)`;
      if (typeof runner.batch === 'function') {
        await runner.batch(insertSql, paramsList);
      } else {
        for (const params of paramsList) await runner.query(insertSql, params);
      }
      return paramsList.length;
    } catch (error) {
      logger.warn('postgres', `Legacy conversation migration skipped for ${userId}: ${error.message}`);
      return 0;
    }
  }

  async migrateAllLegacyConversations() {
    try {
      const users = await db.query('SELECT DISTINCT user_id FROM conversations');
      let migratedUsers = 0;
      for (const row of users) {
        const before = await db.query(
          `SELECT c.id FROM chats c
           JOIN messages m ON m.chat_id = c.id
           WHERE c.user_id = ? AND c.kind = 'main' AND c.archived_at IS NULL
           LIMIT 1`,
          [row.user_id]
        );
        await this.ensureMainChat(row.user_id);
        if (!before.length) migratedUsers++;
      }
      return migratedUsers;
    } catch (error) {
      logger.warn('postgres', `Bulk legacy conversation migration skipped: ${error.message}`);
      return 0;
    }
  }

  async getChatById(chatId) {
    if (!chatId) return null;
    try {
      const [row] = await db.query('SELECT * FROM chats WHERE id = ? LIMIT 1', [chatId]);
      return mapChat(row);
    } catch (error) {
      logger.error('postgres', `Error loading chat ${chatId}:`, error);
      return null;
    }
  }

  async createSideChat(userId, { title = null, parentChatId = null, contextMode = 'fresh', scopeType = 'chat', scopeId = null } = {}) {
    const id = crypto.randomUUID();
    const resolvedScopeId = scopeId || id;
    await db.query(
      `INSERT INTO chats (id, user_id, kind, scope_type, scope_id, title, parent_chat_id, context_mode)
       VALUES (?, ?, 'side', ?, ?, ?, ?, ?)`,
      [id, userId, scopeType, resolvedScopeId, title, parentChatId, contextMode]
    );
    return this.getChatById(id);
  }

  async resolveChat(userId, chatId = null, runner = db) {
    if (chatId) {
      const [row] = await runner.query('SELECT * FROM chats WHERE id = ? AND user_id = ? LIMIT 1', [chatId, userId]);
      if (row) return mapChat(row);
    }
    return this.ensureMainChat(userId, runner);
  }

  async getRecentMessages(userId, { chatId = null, limit = RECENT_HISTORY_FETCH_LIMIT } = {}) {
    try {
      const chat = await this.resolveChat(userId, chatId);
      if (!chat) return [];

      const rows = await db.query(
        `SELECT * FROM messages
         WHERE chat_id = ? AND deleted_at IS NULL
         ORDER BY id DESC
         LIMIT ?`,
        [chat.id, limit]
      );
      return rows.map(mapMessage).reverse();
    } catch (error) {
      logger.error('postgres', `Error getting conversation history for ${userId}:`, error);
      return [];
    }
  }

  async getHistory(userId, limit = RECENT_HISTORY_FETCH_LIMIT) {
    return this.getRecentMessages(userId, { limit });
  }

  async getOlderMessages(chatId, { beforeId = null, limit = 200 } = {}) {
    if (!chatId) return [];
    try {
      const rows = beforeId
        ? await db.query(
          `SELECT * FROM messages
           WHERE chat_id = ? AND deleted_at IS NULL AND id < ?
           ORDER BY id DESC
           LIMIT ?`,
          [chatId, beforeId, limit]
        )
        : await db.query(
          `SELECT * FROM messages
           WHERE chat_id = ? AND deleted_at IS NULL
           ORDER BY id DESC
           LIMIT ?`,
          [chatId, limit]
        );
      return rows.map(mapMessage).reverse();
    } catch (error) {
      logger.error('postgres', `Error loading older messages for chat ${chatId}:`, error);
      return [];
    }
  }

  async getUnsummarizedMessages(chatId, summaryUntilMessageId = null) {
    if (!chatId) return [];
    const afterId = Number(summaryUntilMessageId || 0);
    const rows = await db.query(
      `SELECT * FROM messages
       WHERE chat_id = ? AND deleted_at IS NULL AND id > ?
       ORDER BY id ASC`,
      [chatId, afterId]
    );
    return rows.map(mapMessage);
  }

  /** Ghi lượt chat theo thứ tự trong transaction và đẩy outbox job vào `memory_jobs` atomically. */
  async appendMessages(userId, messages, options = {}) {
    const turns = (Array.isArray(messages) ? messages : [])
      .filter((msg) => CHAT_ROLES.has(msg?.role) && typeof msg.content === 'string');
    if (!turns.length) return { ok: false, chat: null, insertedMessages: [] };

    const queueKey = options.chatId ? `${userId}:${options.chatId}` : userId;
    const previous = this.appendQueues.get(queueKey) || Promise.resolve();
    const run = previous.then(() => this.appendNow(userId, turns, options));
    const tail = run.catch(() => { });
    this.appendQueues.set(queueKey, tail);
    void tail.then(() => {
      if (this.appendQueues.get(queueKey) === tail) this.appendQueues.delete(queueKey);
    });
    return run;
  }

  async appendNow(userId, turns, options = {}) {
    const {
      chatId = null,
      source = 'discord',
      guildId = null,
      channelId = null,
      enqueueJobs = [],
    } = options;

    try {
      return await db.transaction(async (conn) => {
        await conn.query('SELECT pg_advisory_xact_lock(?, hashtext(?))', [APPEND_LOCK_NAMESPACE, userId]);

        const chat = await this.resolveChat(userId, chatId, conn);
        if (!chat) throw new Error(`Could not resolve chat for user ${userId}`);

        const insertedMessages = [];
        for (const turn of turns) {
          const tokenCount = Number.isInteger(turn.tokenCount)
            ? turn.tokenCount
            : TokenBudget.estimateTokens(turn.content);
          const [row] = await conn.query(
            `INSERT INTO messages (chat_id, user_id, role, content, token_count, source, guild_id, channel_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             RETURNING *`,
            [chat.id, userId, turn.role, turn.content, tokenCount, source, guildId, channelId]
          );
          if (row) insertedMessages.push(mapMessage(row));
        }

        await conn.query('UPDATE chats SET updated_at = NOW() WHERE id = ?', [chat.id]);

        if (Array.isArray(enqueueJobs) && enqueueJobs.length) {
          for (const job of enqueueJobs) {
            if (!job?.type) continue;
            const jobId = crypto.randomUUID();
            const runAfter = job.runAfter instanceof Date ? job.runAfter : new Date();
            await conn.query(
              `INSERT INTO memory_jobs (id, user_id, chat_id, type, payload, status, run_after)
               VALUES (?, ?, ?, ?, ?, 'queued', ?)`,
              [jobId, userId, chat.id, job.type, JSON.stringify(job.payload || {}), runAfter]
            );
          }
        }

        return { ok: true, chat, insertedMessages };
      });
    } catch (error) {
      logger.error('postgres', `Error appending messages for ${userId}:`, error);
      return { ok: false, chat: null, insertedMessages: [] };
    }
  }

  async append(userId, messages, optionsOrKeep = {}) {
    const options = (optionsOrKeep && typeof optionsOrKeep === 'object') ? optionsOrKeep : {};
    const result = await this.appendMessages(userId, messages, options);
    return Boolean(result?.ok);
  }

  /** Chạy callback compaction dưới PostgreSQL advisory lock theo chatId để tránh xung đột. */
  async withCompactionLock(chatId, work) {
    return db.transaction(async (conn) => {
      await conn.query('SELECT pg_advisory_xact_lock(?, hashtext(?))', [COMPACT_LOCK_NAMESPACE, String(chatId)]);
      return work(conn);
    });
  }

  async saveCompactionResult(conn, {
    chatId,
    fromMessageId,
    toMessageId,
    level = 1,
    summary,
    decisions = [],
    openTasks = [],
    entities = [],
    facts = [],
    unresolvedQuestions = [],
    rollingSummary,
    tokenCount = null,
    model = null,
  }) {
    const runner = conn || db;
    const id = crypto.randomUUID();
    await runner.query(
      `INSERT INTO conversation_summaries (
         id, chat_id, from_message_id, to_message_id, level, summary,
         decisions, open_tasks, entities, facts, unresolved_questions, token_count, model
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        chatId,
        fromMessageId,
        toMessageId,
        level,
        summary,
        JSON.stringify(decisions),
        JSON.stringify(openTasks),
        JSON.stringify(entities),
        JSON.stringify(facts),
        JSON.stringify(unresolvedQuestions),
        tokenCount,
        model,
      ]
    );

    await runner.query(
      `UPDATE chats
       SET summary = ?,
           summary_until_message_id = GREATEST(COALESCE(summary_until_message_id, 0), ?),
           summary_version = summary_version + 1,
           updated_at = NOW()
       WHERE id = ?`,
      [rollingSummary, toMessageId, chatId]
    );

    return id;
  }

  async getSummaries(chatId, { level = null, limit = 20 } = {}, runner = db) {
    if (!chatId) return [];
    const rows = level !== null
      ? await runner.query(
        `SELECT * FROM conversation_summaries
         WHERE chat_id = ? AND level = ?
         ORDER BY to_message_id DESC
         LIMIT ?`,
        [chatId, level, limit]
      )
      : await runner.query(
        `SELECT * FROM conversation_summaries
         WHERE chat_id = ?
         ORDER BY level DESC, to_message_id DESC
         LIMIT ?`,
        [chatId, limit]
      );
    return rows.map(mapSummary).reverse();
  }

  async getHistoryStats(userId, chatId = null) {
    try {
      const chat = await this.resolveChat(userId, chatId);
      if (!chat) return { count: 0, totalTokens: 0, firstTimestamp: null, chat: null };
      const [row] = await db.query(
        `SELECT COUNT(*) AS n,
                COALESCE(SUM(COALESCE(token_count, 0)), 0) AS tokens,
                MIN(created_at) AS first_at
         FROM messages
         WHERE chat_id = ? AND deleted_at IS NULL`,
        [chat.id]
      );
      return {
        count: Number(row?.n || 0),
        totalTokens: Number(row?.tokens || 0),
        firstTimestamp: row?.first_at ? toTimestampMs(row.first_at) : null,
        chat,
      };
    } catch (error) {
      logger.error('postgres', `Error getting history stats for ${userId}:`, error);
      return { count: 0, totalTokens: 0, firstTimestamp: null, chat: null };
    }
  }

  /** Xóa tin nhắn và summary của chat, vẫn giữ lại long-term memory_items. */
  async clear(userId, { chatId = null } = {}) {
    try {
      await db.transaction(async (conn) => {
        if (chatId) {
          await conn.query('DELETE FROM conversation_summaries WHERE chat_id = ?', [chatId]);
          await conn.query('DELETE FROM messages WHERE chat_id = ? AND user_id = ?', [chatId, userId]);
          await conn.query(
            `UPDATE chats SET summary = NULL, summary_until_message_id = NULL, summary_version = 0, updated_at = NOW()
             WHERE id = ? AND user_id = ?`,
            [chatId, userId]
          );
          await conn.query(
            `DELETE FROM memory_jobs WHERE chat_id = ? AND type IN ('compact_chat', 'rebuild_summary')`,
            [chatId]
          );
          return;
        }

        const userChats = await conn.query('SELECT id FROM chats WHERE user_id = ?', [userId]);
        for (const row of userChats) {
          await conn.query('DELETE FROM conversation_summaries WHERE chat_id = ?', [row.id]);
        }
        await conn.query('DELETE FROM messages WHERE user_id = ?', [userId]);
        await conn.query(
          `UPDATE chats SET summary = NULL, summary_until_message_id = NULL, summary_version = 0, updated_at = NOW()
           WHERE user_id = ?`,
          [userId]
        );
        await conn.query(
          `DELETE FROM memory_jobs WHERE user_id = ? AND type IN ('compact_chat', 'rebuild_summary')`,
          [userId]
        );
        await conn.query('DELETE FROM conversations WHERE user_id = ?', [userId]);
      });
      return true;
    } catch (error) {
      logger.error('postgres', `Error clearing conversation for ${userId}:`, error);
      return false;
    }
  }

  /** Dành cho owner: xóa lịch sử chat của toàn bộ user, giữ nguyên long-term memory. */
  async clearAll() {
    try {
      await db.transaction(async (conn) => {
        await conn.query('DELETE FROM conversation_summaries');
        await conn.query('DELETE FROM messages');
        await conn.query(`DELETE FROM memory_jobs WHERE type IN ('compact_chat', 'rebuild_summary')`);
        await conn.query('DELETE FROM chats');
        await conn.query('DELETE FROM conversations');
      });
      logger.info('postgres', 'Conversation history reset');
      return true;
    } catch (error) {
      logger.error('postgres', 'Error resetting conversation history:', error);
      return false;
    }
  }

  async cleanupOld(retentionDays = MESSAGE_RETENTION_DAYS) {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
    try {
      const cutoff = new Date(Date.now() - retentionDays * 86400000);
      const result = await db.query('DELETE FROM messages WHERE created_at < ?', [cutoff]);
      const deleted = Number(result?.affectedRows || 0);
      if (deleted) logger.info('postgres', `Cleaned up ${deleted} messages older than ${retentionDays} days`);
      return deleted;
    } catch (error) {
      logger.error('postgres', 'Error cleaning up old messages:', error);
      return 0;
    }
  }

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
module.exports.mapChat = mapChat;
module.exports.mapMessage = mapMessage;
module.exports.mapSummary = mapSummary;
