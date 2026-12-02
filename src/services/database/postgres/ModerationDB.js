const db = require('./client');
const logger = require('../../../utils/core/logger');
const { MOD_LOG_RETENTION_DAYS, MOD_LOG_CLEANUP_INTERVAL_MS } = require('../../../config/constants');

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days to keep mod logs: MOD_LOG_RETENTION_DAYS when set (0 = keep all), else the default. */
function logRetentionDays() {
  const value = parseInt(process.env.MOD_LOG_RETENTION_DAYS, 10);
  return Number.isInteger(value) && value >= 0 ? value : MOD_LOG_RETENTION_DAYS;
}

class ModerationDB {
  constructor() {
    this.logCleanupTimer = null;
  }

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

  /** Delete mod logs older than `days`. 0 or less keeps everything. Returns the number deleted. */
  async cleanupOldLogs(days = logRetentionDays()) {
    if (!(days > 0)) return 0;
    try {
      const result = await db.query('DELETE FROM mod_logs WHERE created_at < ?', [new Date(Date.now() - days * DAY_MS)]);
      if (result.affectedRows) logger.info('postgres', `Deleted ${result.affectedRows} mod logs older than ${days} days`);
      return result.affectedRows;
    } catch (error) {
      logger.error('postgres', 'Error cleaning up old mod logs:', error);
      return 0;
    }
  }

  /** Clean up now, then once a day. Does nothing when retention is 0. Safe to call twice. */
  async startLogCleanup() {
    if (!(logRetentionDays() > 0)) return;
    await this.cleanupOldLogs();
    if (this.logCleanupTimer) return;
    this.logCleanupTimer = setInterval(() => void this.cleanupOldLogs(), MOD_LOG_CLEANUP_INTERVAL_MS);
    this.logCleanupTimer.unref?.();
  }

  stopLogCleanup() {
    if (this.logCleanupTimer) clearInterval(this.logCleanupTimer);
    this.logCleanupTimer = null;
  }
}

module.exports = new ModerationDB();
module.exports.logRetentionDays = logRetentionDays;
