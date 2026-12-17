const db = require('./client');
const logger = require('../../../utils/core/logger');

/** Các cột mà command được phép cập nhật trực tiếp. */
const WRITABLE_COLUMNS = new Set(['bio', 'color', 'background', 'language']);
/** Các bảng chứa dữ liệu theo từng user sẽ bị xóa khi reset toàn bộ dữ liệu. */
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
  /** Dòng dữ liệu profile thô đã parse các cột JSON; trả về mặc định nếu user chưa có bản ghi. */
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
   * Cấu hình cá nhân hóa do user thiết lập qua /personalize hoặc dashboard
   * (lưu trong extra_data: { personalInfo, privacy }).
   */
  async getPersonalization(userId) {
    const profile = await this.get(userId);
    const extra = profile?.extraData || {};
    return {
      personalInfo: parseJson(extra.personalInfo, {}),
      privacy: parseJson(extra.privacy, {}),
    };
  }

  /** Gộp `{ personalInfo, privacy }` vào extra_data trong một transaction. */
  async mergePersonalization(userId, { personalInfo = {}, privacy = {} } = {}) {
    try {
      // Tạo bản ghi ngoài transaction: xem EconomyDB.ensureWallets.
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

  /** Xóa toàn bộ dữ liệu profile, level, economy và consent. Chỉ dành cho owner. */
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
