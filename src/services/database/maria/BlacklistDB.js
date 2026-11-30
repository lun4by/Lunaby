const maria = require('./client');
const logger = require('../../../utils/core/logger');

const TABLES = {
  user: { table: 'user_blacklist', idColumn: 'user_id' },
  guild: { table: 'guild_blacklist', idColumn: 'guild_id' },
};

/** User and guild blacklist rows. `type` is 'user' or 'guild'. */
class BlacklistDB {
  async find(type, id) {
    const { table, idColumn } = TABLES[type];
    const [row] = await maria.query(
      `SELECT ${idColumn}, reason, created_at, created_by FROM ${table} WHERE ${idColumn} = ? LIMIT 1`,
      [id]
    );
    return row || null;
  }

  async add(type, id, reason = null, createdBy = null) {
    const { table, idColumn } = TABLES[type];
    const result = await maria.query(
      `INSERT INTO ${table} (${idColumn}, reason, created_by) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE reason = VALUES(reason), created_by = VALUES(created_by), created_at = CURRENT_TIMESTAMP`,
      [id, reason, createdBy]
    );
    return Number(result.affectedRows || 0) > 0;
  }

  async remove(type, id) {
    const { table, idColumn } = TABLES[type];
    const result = await maria.query(`DELETE FROM ${table} WHERE ${idColumn} = ?`, [id]);
    return Number(result.affectedRows || 0) > 0;
  }

  async list(type, limit = 100) {
    const { table, idColumn } = TABLES[type];
    try {
      return await maria.query(
        `SELECT ${idColumn}, reason, created_by, created_at FROM ${table} ORDER BY created_at DESC LIMIT ?`,
        [limit]
      );
    } catch (error) {
      logger.error('mariadb', `Error listing ${type} blacklist:`, error);
      return [];
    }
  }
}

module.exports = new BlacklistDB();
