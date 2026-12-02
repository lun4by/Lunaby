const db = require('./client');
const logger = require('../../../utils/core/logger');

class BotSettingsDB {
  async get(key) {
    try {
      const [row] = await db.query('SELECT setting_value FROM bot_settings WHERE setting_key = ? LIMIT 1', [key]);
      return row ? row.setting_value : null;
    } catch (error) {
      logger.error('postgres', `Error getting bot setting ${key}:`, error);
      return null;
    }
  }

  async set(key, value, updatedBy) {
    try {
      await db.query(
        `INSERT INTO bot_settings (setting_key, setting_value, updated_by) VALUES (?, ?, ?)
         ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_by = EXCLUDED.updated_by`,
        [key, value, updatedBy]
      );
      return true;
    } catch (error) {
      logger.error('postgres', `Error setting bot setting ${key}:`, error);
      return false;
    }
  }
}

module.exports = new BotSettingsDB();
