const db = require('./client');
const logger = require('../../../utils/core/logger');

class ModerationDB {
  async getSettings(guildId) {
    try {
      const [row] = await db.query('SELECT * FROM mod_settings WHERE guild_id = ? LIMIT 1', [guildId]);
      if (!row) return null;
      return {
        guildId: row.guild_id,
        logChannelId: row.log_channel_id,
        modActionLogs: !!row.mod_action_logs,
        monitorLogs: !!row.monitor_logs,
        updatedBy: row.updated_by,
        updatedAt: row.updated_at,
      };
    } catch (error) {
      logger.error('postgres', 'Error getting mod settings:', error);
      return null;
    }
  }

  async setSettings(guildId, { logChannelId, modActionLogs = true, monitorLogs = true, updatedBy }) {
    try {
      await db.query(
        `INSERT INTO mod_settings (guild_id, log_channel_id, mod_action_logs, monitor_logs, updated_by)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (guild_id) DO UPDATE SET
           log_channel_id = EXCLUDED.log_channel_id,
           mod_action_logs = EXCLUDED.mod_action_logs,
           monitor_logs = EXCLUDED.monitor_logs,
           updated_by = EXCLUDED.updated_by`,
        [guildId, logChannelId, modActionLogs, monitorLogs, updatedBy]
      );
      return true;
    } catch (error) {
      logger.error('postgres', 'Error setting mod settings:', error);
      return false;
    }
  }

  async addWarning(guildId, userId, moderatorId, reason) {
    try {
      await db.query(
        'INSERT INTO mod_warnings (guild_id, user_id, moderator_id, reason) VALUES (?, ?, ?, ?)',
        [guildId, userId, moderatorId, reason]
      );
      return true;
    } catch (error) {
      logger.error('postgres', 'Error adding warning:', error);
      return false;
    }
  }

  async getWarnings(guildId, userId) {
    try {
      return await db.query(
        `SELECT id, moderator_id AS "moderatorId", reason, created_at AS timestamp
         FROM mod_warnings WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC`,
        [guildId, userId]
      );
    } catch (error) {
      logger.error('postgres', 'Error getting warnings:', error);
      return [];
    }
  }

  async getWarningCount(guildId, userId) {
    try {
      const [row] = await db.query(
        'SELECT COUNT(*) AS count FROM mod_warnings WHERE guild_id = ? AND user_id = ?',
        [guildId, userId]
      );
      return Number(row?.count || 0);
    } catch (error) {
      logger.error('postgres', 'Error getting warning count:', error);
      return 0;
    }
  }

  async clearAllWarnings(guildId, userId) {
    try {
      const result = await db.query('DELETE FROM mod_warnings WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
      return Number(result.affectedRows || 0);
    } catch (error) {
      logger.error('postgres', 'Error clearing warnings:', error);
      return 0;
    }
  }

  async clearLatestWarning(guildId, userId) {
    try {
      const result = await db.query(
        `DELETE FROM mod_warnings WHERE id = (
           SELECT id FROM mod_warnings WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1
         )`,
        [guildId, userId]
      );
      return Number(result.affectedRows || 0);
    } catch (error) {
      logger.error('postgres', 'Error clearing latest warning:', error);
      return 0;
    }
  }

  async addModLog(guildId, targetId, moderatorId, action, { reason = null, duration = null, count = null } = {}) {
    try {
      await db.query(
        'INSERT INTO mod_logs (guild_id, target_id, moderator_id, action, reason, duration, count) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [guildId, targetId, moderatorId, action, reason, duration, count]
      );
      return true;
    } catch (error) {
      logger.error('postgres', 'Error adding mod log:', error);
      return false;
    }
  }

  async getModLogs({ guildId, targetId, action, limit = 10 }) {
    try {
      let sql = `SELECT id, target_id AS "targetId", moderator_id AS "moderatorId", action, reason, duration, count,
                        created_at AS timestamp
                 FROM mod_logs WHERE guild_id = ?`;
      const params = [guildId];

      if (targetId) {
        sql += ' AND target_id = ?';
        params.push(targetId);
      }
      if (action) {
        sql += ' AND action = ?';
        params.push(action);
      }

      sql += ' ORDER BY created_at DESC, id DESC LIMIT ?';
      params.push(Math.max(1, Math.min(100, Math.trunc(Number(limit) || 10))));
      return await db.query(sql, params);
    } catch (error) {
      logger.error('postgres', 'Error getting mod logs:', error);
      return [];
    }
  }
}

module.exports = new ModerationDB();
