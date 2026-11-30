const maria = require('./client');

class RoleDB {
  /** Stored role, or null when the user has none. Errors propagate to the caller. */
  async getUserRole(userId) {
    const [row] = await maria.query('SELECT role FROM user_roles WHERE user_id = ? LIMIT 1', [userId]);
    return row?.role || null;
  }

  async setUserRole(userId, role, now = Date.now()) {
    await maria.query(
      `INSERT INTO user_roles (user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE role = VALUES(role), updated_at = VALUES(updated_at)`,
      [userId, role, now, now]
    );
    return true;
  }
}

module.exports = new RoleDB();
