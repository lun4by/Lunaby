const db = require('./client');

function parseJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * AI long-term memory, one row per user (`user_memories`). The document lives
 * in the `data` JSON column; the message counter has its own columns so every
 * message does not rewrite the JSON. Errors are thrown: MemoryService logs them.
 */
class MemoryDB {
  /** Stored document with `interactionStats` filled in, or null when the user has none. */
  async get(userId) {
    const [row] = await db.query(
      'SELECT data, total_messages, last_interaction FROM user_memories WHERE user_id = ? LIMIT 1',
      [userId]
    );
    if (!row) return null;

    return {
      ...parseJson(row.data),
      interactionStats: {
        totalMessages: Number(row.total_messages || 0),
        lastInteraction: row.last_interaction ? new Date(Number(row.last_interaction)) : null,
      },
    };
  }

  /**
   * Read-modify-write the document under a row lock. `mutate(data)` changes
   * `data` in place; it must not do I/O since the row stays locked meanwhile.
   */
  async update(userId, mutate) {
    // Created outside the transaction: see EconomyDB.ensureWallets.
    await db.query('INSERT INTO user_memories (user_id) VALUES (?) ON CONFLICT (user_id) DO NOTHING', [userId]);
    await db.transaction(async (conn) => {
      const [row] = await conn.query('SELECT data FROM user_memories WHERE user_id = ? FOR UPDATE', [userId]);
      const data = parseJson(row?.data);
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

  /** Write a whole document as-is (used by the MongoDB import script). */
  async replace(userId, data, { totalMessages = 0, lastInteraction = null } = {}) {
    await db.query(
      `INSERT INTO user_memories (user_id, data, total_messages, last_interaction) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, total_messages = EXCLUDED.total_messages,
         last_interaction = EXCLUDED.last_interaction`,
      [userId, JSON.stringify(data || {}), totalMessages, lastInteraction]
    );
  }
}

module.exports = new MemoryDB();
