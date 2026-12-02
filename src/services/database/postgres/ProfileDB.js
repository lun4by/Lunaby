const db = require('./client');
const logger = require('../../../utils/core/logger');

/** Columns commands may change directly. */
const WRITABLE_COLUMNS = new Set(['bio', 'color', 'background', 'language']);
/** Tables with per-user data that a full data reset clears. */
const USER_DATA_TABLES = ['user_profiles', 'user_levels', 'user_economy', 'user_consents'];

function parseJson(value, fallback) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

class ProfileDB {
  /** Raw profile row with JSON columns parsed; defaults when the user has none. */
  async get(userId) {
    try {
      const [row] = await db.query('SELECT * FROM user_profiles WHERE user_id = ? LIMIT 1', [userId]);
      return {
        userId,
        globalXp: Number(row?.global_xp || 0),
        globalLevel: Number(row?.global_level || 1),
        bio: row?.bio ?? null,
        color: row?.color ?? null,
        background: row?.background ?? null,
        inventory: parseJson(row?.inventory, []),
        badges: parseJson(row?.badges, []),
        social: parseJson(row?.social, {}),
        cosmetics: parseJson(row?.cosmetics, {}),
        extraData: parseJson(row?.extra_data, {}),
        language: row?.language ?? null,
        updatedAt: row?.updated_at ?? null,
      };
    } catch (error) {
      logger.error('postgres', `Error getting user profile for ${userId}:`, error);
      return null;
    }
  }

  async setFields(userId, fields) {
    const columns = Object.keys(fields).filter((column) => WRITABLE_COLUMNS.has(column));
    if (!columns.length) return true;

    try {
      await db.query(
        `INSERT INTO user_profiles (user_id, ${columns.join(', ')})
         VALUES (?, ${columns.map(() => '?').join(', ')})
         ON CONFLICT (user_id) DO UPDATE SET ${columns.map((column) => `${column} = EXCLUDED.${column}`).join(', ')}`,
        [userId, ...columns.map((column) => fields[column])]
      );
      return true;
    } catch (error) {
      logger.error('postgres', `Error updating user profile for ${userId}:`, error);
      return false;
    }
  }

  /**
   * Personalization the user set through /personalize or the dashboard
   * (stored in extra_data: { personalInfo, privacy }).
   */
  async getPersonalization(userId) {
    const profile = await this.get(userId);
    const extra = profile?.extraData || {};
    return {
      personalInfo: parseJson(extra.personalInfo, {}),
      privacy: parseJson(extra.privacy, {}),
    };
  }

  /** Merge `{ personalInfo, privacy }` into extra_data in one transaction. */
  async mergePersonalization(userId, { personalInfo = {}, privacy = {} } = {}) {
    try {
      // Created outside the transaction: see EconomyDB.ensureWallets.
      await db.query('INSERT INTO user_profiles (user_id) VALUES (?) ON CONFLICT (user_id) DO NOTHING', [userId]);
      await db.transaction(async (conn) => {
        const [row] = await conn.query('SELECT extra_data FROM user_profiles WHERE user_id = ? FOR UPDATE', [userId]);
        const extra = parseJson(row?.extra_data, {});
        extra.personalInfo = { ...parseJson(extra.personalInfo, {}), ...personalInfo };
        extra.privacy = { ...parseJson(extra.privacy, {}), ...privacy };
        await conn.query('UPDATE user_profiles SET extra_data = ? WHERE user_id = ?', [JSON.stringify(extra), userId]);
      });
      return true;
    } catch (error) {
      logger.error('postgres', `Error saving personalization for ${userId}:`, error);
      return false;
    }
  }

  /** Delete all profile, level, economy and consent rows. Owner-only reset. */
  async resetAllUserData() {
    try {
      const deleted = await db.transaction(async (conn) => {
        const counts = {};
        for (const table of USER_DATA_TABLES) {
          const result = await conn.query(`DELETE FROM ${table}`);
          counts[table] = Number(result?.affectedRows || 0);
        }
        return counts;
      });
      return {
        success: true,
        deleted,
        totalDeleted: Object.values(deleted).reduce((sum, count) => sum + count, 0),
      };
    } catch (error) {
      logger.error('postgres', 'Error resetting user data:', error);
      return { success: false, deleted: {}, totalDeleted: 0 };
    }
  }
}

module.exports = new ProfileDB();
