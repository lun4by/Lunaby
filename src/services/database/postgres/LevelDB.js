const db = require('./client');
const logger = require('../../../utils/core/logger');

class LevelDB {
  async getUserXP(guildId, userId) {
    try {
      const [row] = await db.query(
        'SELECT xp, level FROM user_levels WHERE guild_id = ? AND user_id = ? LIMIT 1',
        [guildId, userId]
      );
      return row ? { xp: Number(row.xp), level: Number(row.level) } : { xp: 0, level: 1 };
    } catch (error) {
      logger.error('postgres', 'Error getting user XP:', error);
      return { xp: 0, level: 1 };
    }
  }

  /**
   * Cộng XP nguyên tử trong transaction và trả về tổng mới.
   * `levelFor(xp, level)` quyết định level sau khi cộng.
   */
  async addXP(guildId, userId, amount, levelFor) {
    return db.transaction(async (conn) => {
      await conn.query(
        `INSERT INTO user_levels (guild_id, user_id, xp, level) VALUES (?, ?, ?, 1)
         ON CONFLICT (guild_id, user_id) DO UPDATE SET xp = user_levels.xp + EXCLUDED.xp`,
        [guildId, userId, amount]
      );
      const [row] = await conn.query(
        'SELECT xp, level FROM user_levels WHERE guild_id = ? AND user_id = ? FOR UPDATE',
        [guildId, userId]
      );
      const xp = Number(row.xp);
      const previousLevel = Number(row.level);
      const level = levelFor(xp, previousLevel);

      if (level !== previousLevel) {
        await conn.query('UPDATE user_levels SET level = ? WHERE guild_id = ? AND user_id = ?', [level, guildId, userId]);
      }
      return { xp, level, previousLevel };
    });
  }

  async getGuildLeaderboard(guildId, limit = 10) {
    try {
      return await db.query(
        'SELECT user_id AS "userId", xp, level FROM user_levels WHERE guild_id = ? ORDER BY xp DESC LIMIT ?',
        [guildId, limit]
      );
    } catch (error) {
      logger.error('postgres', 'Error getting guild leaderboard:', error);
      return [];
    }
  }

  /** Thứ hạng tính từ 1 của user trong guild, trả về 0 nếu user chưa có XP tại đó. */
  async getUserRank(guildId, userId) {
    try {
      const [row] = await db.query(
        `SELECT (SELECT COUNT(*) FROM user_levels o WHERE o.guild_id = u.guild_id AND o.xp > u.xp) + 1 AS rank_position
         FROM user_levels u WHERE u.guild_id = ? AND u.user_id = ? LIMIT 1`,
        [guildId, userId]
      );
      return row ? Number(row.rank_position) : 0;
    } catch (error) {
      logger.error('postgres', 'Error getting user rank:', error);
      return 0;
    }
  }
}

module.exports = new LevelDB();
