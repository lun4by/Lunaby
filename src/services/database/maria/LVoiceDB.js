const maria = require('./client');
const logger = require('../../../utils/core/logger');

function mapConfig(row) {
  return {
    guildId: row.guild_id,
    creatorChannelId: row.creator_channel_id,
    categoryId: row.category_id,
    defaultName: row.default_name || '{user}',
    defaultLimit: row.default_limit || 0,
    defaultBitrate: row.default_bitrate || 64000,
  };
}

function mapActive(row) {
  return { channelId: row.channel_id, guildId: row.guild_id, ownerId: row.owner_id };
}

class LVoiceDB {
  async getConfig(guildId) {
    try {
      const [row] = await maria.query('SELECT * FROM lvoice_config WHERE guild_id = ? LIMIT 1', [guildId]);
      return row ? mapConfig(row) : null;
    } catch (error) {
      logger.error('mariadb', 'Error getting LVoice config:', error);
      return null;
    }
  }

  async getAllConfigs() {
    try {
      return (await maria.query('SELECT * FROM lvoice_config')).map(mapConfig);
    } catch (error) {
      logger.error('mariadb', 'Error getting LVoice configs:', error);
      return [];
    }
  }

  async setConfig(guildId, { creatorChannelId, categoryId, defaultName = '{user}', defaultLimit = 0, defaultBitrate = 64000 }) {
    try {
      await maria.query(
        `INSERT INTO lvoice_config (guild_id, creator_channel_id, category_id, default_name, default_limit, default_bitrate)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           creator_channel_id = VALUES(creator_channel_id), category_id = VALUES(category_id),
           default_name = VALUES(default_name), default_limit = VALUES(default_limit),
           default_bitrate = VALUES(default_bitrate)`,
        [guildId, creatorChannelId, categoryId, defaultName, defaultLimit, defaultBitrate]
      );
      return true;
    } catch (error) {
      logger.error('mariadb', 'Error setting LVoice config:', error);
      return false;
    }
  }

  async deleteConfig(guildId) {
    try {
      await maria.transaction(async (conn) => {
        await conn.query('DELETE FROM lvoice_config WHERE guild_id = ?', [guildId]);
        await conn.query('DELETE FROM lvoice_active WHERE guild_id = ?', [guildId]);
      });
      return true;
    } catch (error) {
      logger.error('mariadb', 'Error deleting LVoice config:', error);
      return false;
    }
  }

  async addActive(channelId, guildId, ownerId) {
    try {
      await maria.query('INSERT IGNORE INTO lvoice_active (channel_id, guild_id, owner_id) VALUES (?, ?, ?)', [channelId, guildId, ownerId]);
      return true;
    } catch (error) {
      logger.error('mariadb', 'Error adding active voice:', error);
      return false;
    }
  }

  async removeActive(channelId) {
    try {
      await maria.query('DELETE FROM lvoice_active WHERE channel_id = ?', [channelId]);
      return true;
    } catch (error) {
      logger.error('mariadb', 'Error removing active voice:', error);
      return false;
    }
  }

  async getAllActive() {
    try {
      return (await maria.query('SELECT * FROM lvoice_active')).map(mapActive);
    } catch (error) {
      logger.error('mariadb', 'Error getting active voices:', error);
      return [];
    }
  }
}

module.exports = new LVoiceDB();
