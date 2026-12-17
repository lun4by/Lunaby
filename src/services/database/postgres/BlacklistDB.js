const db = require('./client');
const logger = require('../../../utils/core/logger');

const TABLES = {
  user: { table: 'user_blacklist', idColumn: 'user_id' },
  guild: { table: 'guild_blacklist', idColumn: 'guild_id' },
};

/** Dữ liệu blacklist theo user và guild. `type` là 'user' hoặc 'guild'. */
class BlacklistDB {
  async find(type, id) {
    const { table, idColumn } = TABLES[type];
    const [row] = await db.query(
      `SELECT ${idColumn}, reason, created_at, created_by FROM ${table} WHERE ${idColumn} = ? LIMIT 1`,
      [id]
    );
    return row || null;
  }

  async add(type, id, reason = null, createdBy = null) {
    const { table, idColumn } = TABLES[type];
    const result = await db.query(
      `INSERT INTO ${table} (${idColumn}, reason, created_by) VALUES (?, ?, ?)
       ON CONFLICT (${idColumn}) DO UPDATE SET reason = EXCLUDED.reason, created_by = EXCLUDED.created_by, created_at = NOW()`,
      [id, reason, createdBy]
    );
    return Number(result.affectedRows || 0) > 0;
  }

  async remove(type, id) {
    const { table, idColumn } = TABLES[type];
    const result = await db.query(`DELETE FROM ${table} WHERE ${idColumn} = ?`, [id]);
    return Number(result.affectedRows || 0) > 0;
  }

  async list(type, limit = 100) {
    const { table, idColumn } = TABLES[type];
    try {
      return await db.query(
        `SELECT ${idColumn}, reason, created_by, created_at FROM ${table} ORDER BY created_at DESC LIMIT ?`,
        [limit]
      );
    } catch (error) {
      logger.error('postgres', `Error listing ${type} blacklist:`, error);
      return [];
    }
  }
}

module.exports = new BlacklistDB();
