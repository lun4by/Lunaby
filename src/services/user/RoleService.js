const RoleDB = require('../database/postgres/RoleDB');
const TtlCache = require('../../utils/core/ttlCache');
const logger = require('../../utils/core/logger');
const { USER_ROLES } = require('../../config/constants');

const VALID_ROLES = Object.values(USER_ROLES);

/** Các role cấp bot (owner/admin/pro/user). Được tra cứu nhiều lần trên mỗi tin nhắn nên cần cache. */
class RoleService {
  constructor() {
    this.ownerId = process.env.OWNER_ID?.trim() || null;
    this.cache = new TtlCache(5 * 60 * 1000);
  }

  isOwner(userId) {
    return Boolean(this.ownerId) && userId === this.ownerId;
  }

  isPrivilegedRole(role) {
    return role === USER_ROLES.OWNER || role === USER_ROLES.ADMIN;
  }

  async getUserRole(userId) {
    if (this.isOwner(userId)) return USER_ROLES.OWNER;

    return this.cache.wrap(userId, async () => {
      try {
        return (await RoleDB.getUserRole(userId)) || USER_ROLES.USER;
      } catch (error) {
        logger.error('role_service', `Error while fetching role for ${userId}:`, error);
        return USER_ROLES.USER;
      }
    });
  }

  async setUserRole(userId, role) {
    if (!VALID_ROLES.includes(role)) {
      throw new Error(`Vai trò không hợp lệ: ${role}. Các vai trò hợp lệ: ${VALID_ROLES.join(', ')}`);
    }

    await RoleDB.setUserRole(userId, role);
    this.cache.set(userId, role);
    // Lazy require vì QuotaService cũng phụ thuộc vào RoleService.
    await require('./QuotaService').syncQuotaForRole(userId, role);
    return true;
  }
}

module.exports = new RoleService();
