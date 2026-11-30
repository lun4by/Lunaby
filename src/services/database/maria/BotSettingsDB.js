const maria = require('./client');
const logger = require('../../../utils/core/logger');

class BotSettingsDB {
  async get(key) {
    try {
      const [row] = await maria.query('SELECT setting_value FROM bot_settings WHERE setting_key = ? LIMIT 1', [key]);
      return row ? row.setting_value : null;
    } catch (error) {
      logger.error('mariadb', `Error getting bot setting ${key}:`, error);
      return null;
    }
  }

  async set(key, value, updatedBy) {
    try {
      await maria.query(
        `INSERT INTO bot_settings (setting_key, setting_value, updated_by) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
        [key, value, updatedBy]
      );
      return true;
    } catch (error) {
      logger.error('mariadb', `Error setting bot setting ${key}:`, error);
      return false;
    }
  }
}

module.exports = new BotSettingsDB();
