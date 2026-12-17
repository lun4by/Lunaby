const crypto = require('node:crypto');
const db = require('./client');
const { DEFAULT_SCOPE_TYPE } = require('../../../config/constants');

function parseJson(value, fallback = {}) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function toTimestampMs(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function mapMemoryItem(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    type: row.type,
    attributeKey: row.attribute_key || null,
    content: row.content,
    contentHash: row.content_hash,
    tags: Array.isArray(row.tags) ? row.tags : parseJson(row.tags, []),
    embedding: Array.isArray(row.embedding) ? row.embedding : parseJson(row.embedding, null),
    importance: Number(row.importance || 5),
    confidence: Number(row.confidence ?? 0.8),
    sensitivity: row.sensitivity || 'normal',
    status: row.status || 'active',
    validFrom: toTimestampMs(row.valid_from),
    validUntil: toTimestampMs(row.valid_until),
    lastConfirmedAt: toTimestampMs(row.last_confirmed_at),
    supersededBy: row.superseded_by || null,
    createdAt: toTimestampMs(row.created_at),
    updatedAt: toTimestampMs(row.updated_at),
  };
}

function mapJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    chatId: row.chat_id || null,
    type: row.type,
    payload: parseJson(row.payload, {}),
    status: row.status,
    attempts: Number(row.attempts || 0),
    runAfter: toTimestampMs(row.run_after),
    lockedAt: toTimestampMs(row.locked_at),
    lastError: row.last_error || null,
    createdAt: toTimestampMs(row.created_at),
  };
}

/**
 * Repository cho long-term memory và hàng đợi job (`memory_items`, `memory_sources`,
 * `memory_tombstones`, `memory_jobs`), vẫn giữ tương thích `user_memories`.
 */
class MemoryDB {
  async get(userId) {
    const [row] = await db.query(
      'SELECT data, total_messages, last_interaction FROM user_memories WHERE user_id = ? LIMIT 1',
      [userId]
    );
    if (!row) return null;

    return {
      ...parseJson(row.data, {}),
      interactionStats: {
        totalMessages: Number(row.total_messages || 0),
        lastInteraction: row.last_interaction ? new Date(Number(row.last_interaction)) : null,
      },
    };
  }

  async update(userId, mutate) {
    await db.query('INSERT INTO user_memories (user_id) VALUES (?) ON CONFLICT (user_id) DO NOTHING', [userId]);
    await db.transaction(async (conn) => {
      const [row] = await conn.query('SELECT data FROM user_memories WHERE user_id = ? FOR UPDATE', [userId]);
      const data = parseJson(row?.data, {});
      mutate(data);
      delete data.interactionStats;
      await conn.query('UPDATE user_memories SET data = ? WHERE user_id = ?', [JSON.stringify(data), userId]);
    });
  }

  async recordInteraction(userId, at = Date.now()) {
    await db.query(
      `INSERT INTO user_memories (user_id, total_messages, last_interaction) VALUES (?, 1, ?)
       ON CONFLICT (user_id) DO UPDATE SET total_messages = user_memories.total_messages + 1, last_interaction = EXCLUDED.last_interaction`,
      [userId, at]
    );
  }

  async delete(userId) {
    await db.query('DELETE FROM user_memories WHERE user_id = ?', [userId]);
  }

  async listItems(userId, {
    scopeType = DEFAULT_SCOPE_TYPE,
    scopeId = null,
    statuses = ['active'],
    types = null,
    includeExpired = false,
  } = {}) {
    const where = ['user_id = ?'];
    const params = [userId];

    if (scopeType) {
      where.push('scope_type = ?');
      params.push(scopeType);
    }
    if (scopeId) {
      where.push('scope_id = ?');
      params.push(scopeId);
    }
    if (Array.isArray(statuses) && statuses.length) {
      where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    if (Array.isArray(types) && types.length) {
      where.push(`type IN (${types.map(() => '?').join(', ')})`);
      params.push(...types);
    }
    if (!includeExpired) {
      where.push('(valid_until IS NULL OR valid_until > NOW())');
    }

    const rows = await db.query(
      `SELECT * FROM memory_items WHERE ${where.join(' AND ')} ORDER BY updated_at DESC`,
      params
    );
    return rows.map(mapMemoryItem);
  }

  async getItemById(userId, itemId) {
    const [row] = await db.query(
      'SELECT * FROM memory_items WHERE id = ? AND user_id = ? LIMIT 1',
      [itemId, userId]
    );
    return mapMemoryItem(row);
  }

  async findActiveByAttribute(userId, attributeKey, { scopeType = DEFAULT_SCOPE_TYPE, scopeId = null } = {}) {
    if (!attributeKey) return [];
    const resolvedScopeId = scopeId || userId;
    const rows = await db.query(
      `SELECT * FROM memory_items
       WHERE user_id = ? AND scope_type = ? AND scope_id = ? AND attribute_key = ? AND status = 'active'
       ORDER BY updated_at DESC`,
      [userId, scopeType, resolvedScopeId, attributeKey]
    );
    return rows.map(mapMemoryItem);
  }

  async getTombstoneHashes(userId) {
    const rows = await db.query('SELECT content_hash FROM memory_tombstones WHERE user_id = ?', [userId]);
    return new Set(rows.map((r) => r.content_hash));
  }

  async isTombstoned(userId, contentHash) {
    const [row] = await db.query(
      'SELECT 1 AS hit FROM memory_tombstones WHERE user_id = ? AND content_hash = ? LIMIT 1',
      [userId, contentHash]
    );
    return Boolean(row?.hit);
  }

  async createItem({
    userId,
    scopeType = DEFAULT_SCOPE_TYPE,
    scopeId = null,
    type = 'fact',
    attributeKey = null,
    content,
    contentHash,
    tags = [],
    embedding = null,
    importance = 5,
    confidence = 0.8,
    sensitivity = 'normal',
    status = 'active',
    validFrom = null,
    validUntil = null,
    lastConfirmedAt = new Date(),
    source = 'auto-extracted',
    messageId = null,
    chatId = null,
    quote = null,
    supersedeIds = [],
    clearTombstone = false,
  }) {
    const resolvedScopeId = scopeId || userId;
    const itemId = crypto.randomUUID();

    return db.transaction(async (conn) => {
      if (clearTombstone && contentHash) {
        await conn.query('DELETE FROM memory_tombstones WHERE user_id = ? AND content_hash = ?', [userId, contentHash]);
      }

      const [row] = await conn.query(
        `INSERT INTO memory_items (
           id, user_id, scope_type, scope_id, type, attribute_key, content, content_hash,
           tags, embedding, importance, confidence, sensitivity, status,
           valid_from, valid_until, last_confirmed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
        [
          itemId,
          userId,
          scopeType,
          resolvedScopeId,
          type,
          attributeKey,
          content,
          contentHash,
          JSON.stringify(Array.isArray(tags) ? tags : []),
          embedding ? JSON.stringify(embedding) : null,
          importance,
          confidence,
          sensitivity,
          status,
          validFrom,
          validUntil,
          lastConfirmedAt,
        ]
      );

      if (Array.isArray(supersedeIds) && supersedeIds.length) {
        for (const oldId of supersedeIds) {
          await conn.query(
            `UPDATE memory_items
             SET status = 'superseded', superseded_by = ?, updated_at = NOW()
             WHERE id = ? AND user_id = ? AND status IN ('active', 'candidate')`,
            [itemId, oldId, userId]
          );
        }
      }

      await conn.query(
        `INSERT INTO memory_sources (memory_id, message_id, chat_id, source, quote)
         VALUES (?, ?, ?, ?, ?)`,
        [itemId, messageId, chatId, source, quote]
      );

      return mapMemoryItem(row);
    });
  }

  async confirmCandidate(userId, itemId, { importance = null, confidence = 0.85 } = {}) {
    await db.query(
      `UPDATE memory_items
       SET status = 'active',
           confidence = GREATEST(confidence, ?),
           importance = COALESCE(?, importance),
           last_confirmed_at = NOW(),
           updated_at = NOW()
       WHERE id = ? AND user_id = ? AND status IN ('candidate', 'active')`,
      [confidence, importance, itemId, userId]
    );
  }

  async supersedeWithNewVersion(userId, oldItemId, newItemFields) {
    return this.createItem({
      ...newItemFields,
      userId,
      supersedeIds: [oldItemId, ...(newItemFields.supersedeIds || [])],
    });
  }

  async deleteItem(userId, itemId, { keepTombstone = true } = {}) {
    return db.transaction(async (conn) => {
      const [row] = await conn.query(
        'SELECT id, content_hash FROM memory_items WHERE id = ? AND user_id = ? LIMIT 1',
        [itemId, userId]
      );
      if (!row) return false;

      if (keepTombstone && row.content_hash) {
        await conn.query(
          `INSERT INTO memory_tombstones (user_id, content_hash) VALUES (?, ?)
           ON CONFLICT (user_id, content_hash) DO NOTHING`,
          [userId, row.content_hash]
        );
      }

      await conn.query('UPDATE memory_items SET superseded_by = NULL WHERE superseded_by = ?', [itemId]);
      await conn.query('DELETE FROM memory_sources WHERE memory_id = ?', [itemId]);
      await conn.query('DELETE FROM memory_items WHERE id = ? AND user_id = ?', [itemId, userId]);
      return true;
    });
  }

  async deleteAllUserItems(userId) {
    await db.transaction(async (conn) => {
      const rows = await conn.query('SELECT id FROM memory_items WHERE user_id = ?', [userId]);
      for (const r of rows) {
        await conn.query('DELETE FROM memory_sources WHERE memory_id = ?', [r.id]);
      }
      await conn.query('DELETE FROM memory_items WHERE user_id = ?', [userId]);
      await conn.query('DELETE FROM memory_tombstones WHERE user_id = ?', [userId]);
      await conn.query(
        `DELETE FROM memory_jobs WHERE user_id = ? AND type IN ('extract_memory', 'embed_memory', 'expire_memory')`,
        [userId]
      );
      await conn.query('DELETE FROM user_memories WHERE user_id = ?', [userId]);
    });
  }

  async expireDueItems() {
    const result = await db.query(
      `UPDATE memory_items
       SET status = 'expired', updated_at = NOW()
       WHERE status = 'active' AND valid_until IS NOT NULL AND valid_until <= NOW()`
    );
    return Number(result?.affectedRows || 0);
  }

  async countDistinctUsersWithLegacyMemory() {
    const rows = await db.query('SELECT DISTINCT user_id FROM user_memories');
    return rows.map((r) => r.user_id);
  }

  async enqueueJob({ userId, chatId = null, type, payload = {}, runAfter = new Date(), dedupeQueued = false }, runner = db) {
    if (dedupeQueued && chatId) {
      const [existing] = await runner.query(
        `SELECT id FROM memory_jobs
         WHERE user_id = ? AND chat_id = ? AND type = ? AND status = 'queued'
         LIMIT 1`,
        [userId, chatId, type]
      );
      if (existing) return existing.id;
    }

    const id = crypto.randomUUID();
    await runner.query(
      `INSERT INTO memory_jobs (id, user_id, chat_id, type, payload, status, run_after)
       VALUES (?, ?, ?, ?, ?, 'queued', ?)`,
      [id, userId, chatId, type, JSON.stringify(payload), runAfter]
    );
    return id;
  }

  async claimNextJob(types = ['extract_memory', 'compact_chat', 'expire_memory', 'embed_memory', 'rebuild_summary']) {
    if (!Array.isArray(types) || !types.length) return null;
    return db.transaction(async (conn) => {
      // Giải phóng lock quá 3 phút để job không bị treo nếu worker bị sập.
      await conn.query(
        `UPDATE memory_jobs
         SET status = 'queued', locked_at = NULL
         WHERE status = 'running' AND locked_at < NOW() - INTERVAL '3 minutes'`
      );

      const placeholders = types.map(() => '?').join(', ');
      const [row] = await conn.query(
        `SELECT * FROM memory_jobs
         WHERE status = 'queued'
           AND run_after <= NOW()
           AND type IN (${placeholders})
         ORDER BY run_after ASC, created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        types
      );
      if (!row) return null;

      const [updated] = await conn.query(
        `UPDATE memory_jobs
         SET status = 'running', attempts = attempts + 1, locked_at = NOW()
         WHERE id = ?
         RETURNING *`,
        [row.id]
      );
      return mapJob(updated || row);
    });
  }

  async completeJob(jobId) {
    await db.query(
      `UPDATE memory_jobs SET status = 'succeeded', locked_at = NULL, last_error = NULL WHERE id = ?`,
      [jobId]
    );
  }

  async failJob(jobId, errorMessage, { maxAttempts = 4, retryDelayMs = 30000 } = {}) {
    const [row] = await db.query('SELECT attempts FROM memory_jobs WHERE id = ? LIMIT 1', [jobId]);
    const attempts = Number(row?.attempts || 1);
    if (attempts < maxAttempts) {
      const nextRun = new Date(Date.now() + retryDelayMs * attempts);
      await db.query(
        `UPDATE memory_jobs
         SET status = 'queued', locked_at = NULL, run_after = ?, last_error = ?
         WHERE id = ?`,
        [nextRun, String(errorMessage || '').slice(0, 1000), jobId]
      );
      return 'requeued';
    }

    await db.query(
      `UPDATE memory_jobs SET status = 'failed', locked_at = NULL, last_error = ? WHERE id = ?`,
      [String(errorMessage || '').slice(0, 1000), jobId]
    );
    return 'failed';
  }

  async cleanupFinishedJobs(olderThanDays = 7) {
    const cutoff = new Date(Date.now() - olderThanDays * 86400000);
    await db.query(
      `DELETE FROM memory_jobs WHERE status IN ('succeeded', 'failed') AND created_at < ?`,
      [cutoff]
    );
  }
}

module.exports = new MemoryDB();
module.exports.mapMemoryItem = mapMemoryItem;
module.exports.mapJob = mapJob;
