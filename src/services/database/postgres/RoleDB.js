const db = require('./client');

class RoleDB {
  /** Role đã lưu, hoặc null nếu user chưa có. Lỗi sẽ được ném ra cho caller xử lý. */
  async getUserRole(userId) {
    const [row] = await db.query('SELECT role FROM user_roles WHERE user_id = ? LIMIT 1', [userId]);
    return row?.role || null;
  }

  async setUserRole(userId, role, now = Date.now()) {
    await db.query(
      `INSERT INTO user_roles (user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = EXCLUDED.updated_at`,
      [userId, role, now, now]
    );
    return true;
  }
}

module.exports = new RoleDB();
