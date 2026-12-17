const BlacklistDB = require('../database/postgres/BlacklistDB');
const TtlCache = require('../../utils/core/ttlCache');
const logger = require('../../utils/core/logger');

/**
 * Quản lý blacklist user và guild. Được kiểm tra trên mọi tin nhắn và interaction,
 * nên kết quả (bao gồm cả trạng thái chưa bị blacklist) được cache 1 phút trên mỗi shard.
 */
class BlacklistService {
  constructor() {
    this.cache = new TtlCache(60 * 1000);
  }

  async lookup(type, id) {
    if (!id) return null;
    return this.cache.wrap(`${type}:${id}`, async () => {
      try {
        return await BlacklistDB.find(type, id);
      } catch (error) {
        logger.error('blacklist_service', `Error while checking ${type} blacklist ${id}:`, error);
        return null;
      }
    });
  }

  isUserBlacklisted(userId) {
    return this.lookup('user', userId);
  }

  isGuildBlacklisted(guildId) {
    return this.lookup('guild', guildId);
  }

  async add(type, id, reason = null, createdBy = null) {
    if (!(await BlacklistDB.add(type, id, reason, createdBy))) {
      throw new Error(type === 'user' ? 'Không thể thêm user vào blacklist.' : 'Không thể thêm server vào blacklist.');
    }
    this.cache.delete(`${type}:${id}`);
    return true;
  }

  async remove(type, id) {
    const removed = await BlacklistDB.remove(type, id);
    this.cache.delete(`${type}:${id}`);
    return removed;
  }

  addUser(userId, reason, createdBy) { return this.add('user', userId, reason, createdBy); }
  removeUser(userId) { return this.remove('user', userId); }
  addGuild(guildId, reason, createdBy) { return this.add('guild', guildId, reason, createdBy); }
  removeGuild(guildId) { return this.remove('guild', guildId); }
  getUsers(limit = 100) { return BlacklistDB.list('user', limit); }
  getGuilds(limit = 100) { return BlacklistDB.list('guild', limit); }
}

module.exports = new BlacklistService();
