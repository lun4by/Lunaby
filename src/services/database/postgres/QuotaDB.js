const db = require('./client');

function mapQuota(row) {
  return {
    userId: row.user_id,
    messageUsage: { current: Number(row.current_usage || 0), total: Number(row.total_usage || 0) },
    imageUsage: { current: Number(row.current_image_usage || 0), total: Number(row.total_image_usage || 0) },
    limits: { period: Number(row.limit_period), imagePeriod: Number(row.image_limit_period) },
    periodStart: Number(row.period_start),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const USAGE_COLUMNS = {
  chat: ['current_usage', 'total_usage'],
  image: ['current_image_usage', 'total_image_usage'],
};

/** Dữ liệu quota. Ném lỗi ra ngoài để QuotaService tự quyết định cách xử lý fallback. */
class QuotaDB {
  async get(userId) {
    const [row] = await db.query('SELECT * FROM user_quotas WHERE user_id = ? LIMIT 1', [userId]);
    return row ? mapQuota(row) : null;
  }

  async create(userId, limitPeriod, imageLimitPeriod, now = Date.now()) {
    await db.query(
      `INSERT INTO user_quotas (user_id, current_usage, total_usage, limit_period, current_image_usage,
         total_image_usage, image_limit_period, period_start, created_at, updated_at)
       VALUES (?, 0, 0, ?, 0, 0, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId, limitPeriod, imageLimitPeriod, now, now, now]
    );
    return this.get(userId);
  }

  async resetCurrentUsage(userId, now = Date.now()) {
    await db.query(
      'UPDATE user_quotas SET current_usage = 0, current_image_usage = 0, period_start = ?, updated_at = ? WHERE user_id = ?',
      [now, now, userId]
    );
  }

  /** `type` là 'chat' hoặc 'image'. */
  async recordUsage(userId, type, amount, now = Date.now()) {
    const [current, total] = USAGE_COLUMNS[type];
    await db.query(
      `UPDATE user_quotas SET ${current} = ${current} + ?, ${total} = ${total} + ?, updated_at = ? WHERE user_id = ?`,
      [amount, amount, now, userId]
    );
  }

  async addLimit(userId, amount, now = Date.now()) {
    await db.query(
      'UPDATE user_quotas SET image_limit_period = GREATEST(0, image_limit_period + ?), updated_at = ? WHERE user_id = ? AND image_limit_period != -1',
      [amount, now, userId]
    );
  }

  async setLimits(userId, limit, imageLimit, now = Date.now()) {
    await db.query(
      'UPDATE user_quotas SET limit_period = ?, image_limit_period = ?, updated_at = ? WHERE user_id = ?',
      [limit, imageLimit, now, userId]
    );
  }
}

module.exports = new QuotaDB();
