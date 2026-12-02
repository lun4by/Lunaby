const logger = require('../../utils/core/logger');
const QuotaDB = require('../database/postgres/QuotaDB');
const RoleService = require('./RoleService');
const { ROLE_LIMITS, ROLE_IMAGE_LIMITS, QUOTA_PERIOD_DAYS, USER_ROLES, UNLIMITED_QUOTA } = require('../../config/constants');

const DAY_MS = 86400000;
const PERIOD_MS = QUOTA_PERIOD_DAYS * DAY_MS;

/** Defaults used by older versions; rows still holding them get the current default. */
const LEGACY_LIMITS = { user: [10] };
const LEGACY_IMAGE_LIMITS = { pro: [25], user: [10] };

function shouldUpgrade(current, expected, legacyValues = []) {
  if (current === expected) return false;
  return expected === UNLIMITED_QUOTA || legacyValues.includes(current);
}

function limitsForRole(role) {
  return {
    period: ROLE_LIMITS[role] ?? ROLE_LIMITS[USER_ROLES.USER],
    imagePeriod: ROLE_IMAGE_LIMITS[role] ?? ROLE_IMAGE_LIMITS[USER_ROLES.USER],
  };
}

/**
 * Message and image quotas over a rolling 30-day period.
 * Owner/admin are unlimited and their usage is not recorded.
 */
class QuotaService {
  /** Quota row for the user: created on first use, period reset when it has expired. */
  async getQuota(userId, role) {
    let quota = await QuotaDB.get(userId);

    if (!quota) {
      const limits = limitsForRole(role);
      return QuotaDB.create(userId, limits.period, limits.imagePeriod);
    }

    const periodStart = quota.periodStart || quota.createdAt;
    if (Date.now() - periodStart > PERIOD_MS) {
      const now = Date.now();
      await QuotaDB.resetCurrentUsage(userId, now);
      quota = {
        ...quota,
        messageUsage: { ...quota.messageUsage, current: 0 },
        imageUsage: { ...quota.imageUsage, current: 0 },
        periodStart: now,
      };
    }

    // Move limits to the role's current ones when they are unlimited or still an old default.
    const roleLimits = limitsForRole(role);
    const nextLimits = {
      period: shouldUpgrade(quota.limits.period, roleLimits.period, LEGACY_LIMITS[role]) ? roleLimits.period : quota.limits.period,
      imagePeriod: shouldUpgrade(quota.limits.imagePeriod, roleLimits.imagePeriod, LEGACY_IMAGE_LIMITS[role])
        ? roleLimits.imagePeriod
        : quota.limits.imagePeriod,
    };
    if (nextLimits.period !== quota.limits.period || nextLimits.imagePeriod !== quota.limits.imagePeriod) {
      await QuotaDB.setLimits(userId, nextLimits.period, nextLimits.imagePeriod);
      quota = { ...quota, limits: nextLimits };
    }

    return quota;
  }

  async check(userId, type, estimated = 1) {
    try {
      const role = await RoleService.getUserRole(userId);
      const quota = await this.getQuota(userId, role);
      const usage = type === 'image' ? quota.imageUsage : quota.messageUsage;
      const limit = type === 'image' ? quota.limits.imagePeriod : quota.limits.period;

      if (RoleService.isPrivilegedRole(role) || limit === UNLIMITED_QUOTA) {
        return { allowed: true, remaining: UNLIMITED_QUOTA, role, current: usage.current, limit: UNLIMITED_QUOTA };
      }

      const remaining = limit - usage.current;
      return { allowed: remaining >= estimated, remaining, role, current: usage.current, limit, estimated };
    } catch (error) {
      // Do not lock users out of the bot because the quota table is unreachable.
      logger.error('quota_service', `Error while checking ${type} quota for ${userId}:`, error);
      return { allowed: true, remaining: 0, role: USER_ROLES.USER, error: error.message };
    }
  }

  canUseMessages(userId, estimated = 1) {
    return this.check(userId, 'chat', estimated);
  }

  canUseImages(userId, estimated = 1) {
    return this.check(userId, 'image', estimated);
  }

  async record(userId, type, amount = 1) {
    try {
      if (RoleService.isPrivilegedRole(await RoleService.getUserRole(userId))) return true;
      await QuotaDB.recordUsage(userId, type, amount);
      return true;
    } catch (error) {
      logger.error('quota_service', `Error while recording ${type} usage for ${userId}:`, error);
      return false;
    }
  }

  recordMessageUsage(userId, amount = 1) {
    return this.record(userId, 'chat', amount);
  }

  recordImageUsage(userId, amount = 1) {
    return this.record(userId, 'image', amount);
  }

  async addQuota(userId, amount) {
    await this.getQuota(userId, await RoleService.getUserRole(userId));
    await QuotaDB.addLimit(userId, amount);
    return true;
  }

  async getUserMessageStats(userId) {
    const role = await RoleService.getUserRole(userId);
    const quota = await this.getQuota(userId, role);
    const periodStart = quota.periodStart || quota.createdAt;
    const isPrivileged = RoleService.isPrivilegedRole(role);
    const messageLimit = isPrivileged ? UNLIMITED_QUOTA : quota.limits.period;
    const imageLimit = isPrivileged ? UNLIMITED_QUOTA : quota.limits.imagePeriod;

    return {
      userId,
      role,
      usage: quota.messageUsage,
      imageUsage: quota.imageUsage,
      limits: { period: messageLimit, imagePeriod: imageLimit },
      remaining: {
        messages: messageLimit === UNLIMITED_QUOTA ? UNLIMITED_QUOTA : messageLimit - quota.messageUsage.current,
        images: imageLimit === UNLIMITED_QUOTA ? UNLIMITED_QUOTA : imageLimit - quota.imageUsage.current,
        days: Math.max(0, Math.ceil((PERIOD_MS - (Date.now() - periodStart)) / DAY_MS)),
      },
      periodStart: quota.periodStart,
      nextReset: periodStart + PERIOD_MS,
    };
  }

  /** Apply the limits of a role after it was assigned. */
  async syncQuotaForRole(userId, role) {
    const limits = limitsForRole(role);
    await this.getQuota(userId, role);
    await QuotaDB.setLimits(userId, limits.period, limits.imagePeriod);
    logger.info('quota_service', `Synced quota for ${userId}: role=${role}, limit=${limits.period}, imageLimit=${limits.imagePeriod}`);
    return true;
  }
}

module.exports = new QuotaService();
