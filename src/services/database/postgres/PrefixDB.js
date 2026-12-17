const db = require('./client');
const logger = require('../../../utils/core/logger');
const TtlCache = require('../../../utils/core/ttlCache');
const { DEFAULT_PREFIX } = require('../../../config/constants');

const SCOPES = {
  user: { table: 'user_prefixes', idColumn: 'user_id' },
  server: { table: 'server_prefixes', idColumn: 'guild_id' },
};

/**
 * Quản lý prefix tùy chỉnh theo từng user và server. Vì được resolve ở mỗi tin nhắn,
 * cả trạng thái không có custom prefix cũng được cache chứ không chỉ những prefix đang tồn tại.
 */
class PrefixDB {
  constructor() {
    this.cache = new TtlCache(5 * 60 * 1000);
  }

  async get(scope, id) {
    const { table, idColumn } = SCOPES[scope];
    return this.cache.wrap(`${scope}:${id}`, async () => {
      try {
        const [row] = await db.query(`SELECT prefix FROM ${table} WHERE ${idColumn} = ? LIMIT 1`, [id]);
        return row?.prefix || null;
      } catch (error) {
        logger.error('postgres', `Error getting ${scope} prefix:`, error);
        return null;
      }
    });
  }

  async set(scope, id, prefix) {
    const { table, idColumn } = SCOPES[scope];
    try {
      await db.query(
        `INSERT INTO ${table} (${idColumn}, prefix) VALUES (?, ?) ON CONFLICT (${idColumn}) DO UPDATE SET prefix = EXCLUDED.prefix`,
        [id, prefix]
      );
      this.cache.set(`${scope}:${id}`, prefix);
      return true;
    } catch (error) {
      logger.error('postgres', `Error setting ${scope} prefix:`, error);
      return false;
    }
  }

  async remove(scope, id) {
    const { table, idColumn } = SCOPES[scope];
    try {
      await db.query(`DELETE FROM ${table} WHERE ${idColumn} = ?`, [id]);
      this.cache.set(`${scope}:${id}`, null);
      return true;
    } catch (error) {
      logger.error('postgres', `Error removing ${scope} prefix:`, error);
      return false;
    }
  }

  getUserPrefix(userId) { return this.get('user', userId); }
  setUserPrefix(userId, prefix) { return this.set('user', userId, prefix); }
  removeUserPrefix(userId) { return this.remove('user', userId); }
  getServerPrefix(guildId) { return this.get('server', guildId); }
  setServerPrefix(guildId, prefix) { return this.set('server', guildId, prefix); }
  removeServerPrefix(guildId) { return this.remove('server', guildId); }

  /** Ưu tiên prefix của user, sau đó tới prefix của server, cuối cùng là mặc định. */
  async resolvePrefix(userId, guildId) {
    return (await this.getUserPrefix(userId))
      || (guildId ? await this.getServerPrefix(guildId) : null)
      || DEFAULT_PREFIX;
  }

  forgetServer(guildId) {
    this.cache.delete(`server:${guildId}`);
  }
}

module.exports = new PrefixDB();
