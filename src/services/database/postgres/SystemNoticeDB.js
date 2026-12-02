const db = require('./client');
const logger = require('../../../utils/core/logger');

function mapNotice(row) {
  return {
    id: row.id,
    guildId: row.guild_id,
    message: row.message,
    startsAt: row.starts_at,
    expiresAt: row.expires_at,
    isActive: row.is_active === undefined ? true : !!row.is_active,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

class SystemNoticeDB {
  /** Returns the new notice id. */
  async create({ message, guildId = null, startsAt, expiresAt, createdBy }) {
    const result = await db.query(
      `INSERT INTO system_notices (guild_id, message, starts_at, expires_at, is_active, created_by)
       VALUES (?, ?, ?, ?, TRUE, ?)
       RETURNING id`,
      [guildId, message, startsAt, expiresAt, createdBy]
    );
    return Number(result[0]?.id || 0);
  }

  /** The notice to show in a guild right now: guild-specific first, then global. */
  async getActive(guildId = null) {
    try {
      const [row] = await db.query(
        `SELECT id, guild_id, message, starts_at, expires_at, created_by, created_at
         FROM system_notices
         WHERE is_active = TRUE AND starts_at <= NOW() AND expires_at > NOW()
           AND (guild_id IS NULL OR guild_id = ?)
         ORDER BY (guild_id IS NULL), id DESC
         LIMIT 1`,
        [guildId]
      );
      return row ? mapNotice(row) : null;
    } catch (error) {
      logger.error('postgres', 'Error getting active system notice:', error);
      return null;
    }
  }

  async list({ guildId = null, limit = 10 } = {}) {
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 10)));
    try {
      const rows = guildId
        ? await db.query(
          `SELECT id, guild_id, message, starts_at, expires_at, is_active, created_by, created_at
           FROM system_notices WHERE guild_id = ? OR guild_id IS NULL ORDER BY id DESC LIMIT ?`,
          [guildId, safeLimit]
        )
        : await db.query(
          `SELECT id, guild_id, message, starts_at, expires_at, is_active, created_by, created_at
           FROM system_notices ORDER BY id DESC LIMIT ?`,
          [safeLimit]
        );
      return rows.map(mapNotice);
    } catch (error) {
      logger.error('postgres', 'Error listing system notices:', error);
      return [];
    }
  }

  async deactivate(noticeId) {
    try {
      const result = await db.query('UPDATE system_notices SET is_active = FALSE WHERE id = ? AND is_active = TRUE', [noticeId]);
      return Number(result?.affectedRows || 0) > 0;
    } catch (error) {
      logger.error('postgres', 'Error deactivating system notice:', error);
      return false;
    }
  }
}

module.exports = new SystemNoticeDB();
