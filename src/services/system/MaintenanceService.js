const BotSettingsDB = require('../database/postgres/BotSettingsDB');
const logger = require('../../utils/core/logger');

const SETTING_KEY = 'maintenance_mode';
const CACHE_TTL_MS = 10 * 1000;

const DEFAULT_STATE = Object.freeze({
  enabled: false,
  reason: null,
  updatedBy: null,
  updatedAt: null,
});

class MaintenanceService {
  constructor() {
    this.cache = null;
    this.cacheExpiresAt = 0;
  }

  isOwner(userId) {
    const ownerId = process.env.OWNER_ID?.trim();
    return Boolean(ownerId) && String(userId) === ownerId;
  }

  clearCache() {
    this.cache = null;
    this.cacheExpiresAt = 0;
  }

  parseState(raw) {
    if (!raw) return { ...DEFAULT_STATE };

    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return {
        enabled: Boolean(parsed?.enabled),
        reason: typeof parsed?.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : null,
        updatedBy: parsed?.updatedBy || null,
        updatedAt: parsed?.updatedAt || null,
      };
    } catch (error) {
      logger.warn('maintenance', 'Failed to parse maintenance_mode setting:', error.message);
      return { ...DEFAULT_STATE };
    }
  }

  async getState({ bypassCache = false } = {}) {
    const now = Date.now();
    if (!bypassCache && this.cache && now < this.cacheExpiresAt) {
      return this.cache;
    }

    try {
      const raw = await BotSettingsDB.get(SETTING_KEY);
      const state = this.parseState(raw);
      this.cache = state;
      this.cacheExpiresAt = Date.now() + CACHE_TTL_MS;
      return state;
    } catch (error) {
      logger.error('maintenance', 'Failed to read maintenance mode state:', error);
      return this.cache || { ...DEFAULT_STATE };
    }
  }

  async isEnabled() {
    const state = await this.getState();
    return state.enabled;
  }

  async shouldBlockUser(userId) {
    if (this.isOwner(userId)) {
      return null;
    }

    const state = await this.getState();
    return state.enabled ? state : null;
  }

  async setState({ enabled, reason = null, updatedBy = 'system' }) {
    const cleanReason = enabled && typeof reason === 'string' && reason.trim()
      ? reason.trim().slice(0, 300)
      : null;

    const state = {
      enabled: Boolean(enabled),
      reason: cleanReason,
      updatedBy: updatedBy ? String(updatedBy) : 'system',
      updatedAt: new Date().toISOString(),
    };

    const saved = await BotSettingsDB.set(SETTING_KEY, JSON.stringify(state), state.updatedBy);
    if (!saved) {
      throw new Error('Failed to persist maintenance mode state');
    }

    this.cache = state;
    this.cacheExpiresAt = Date.now() + CACHE_TTL_MS;
    return state;
  }

  async enable({ reason = null, updatedBy = 'system' } = {}) {
    return this.setState({ enabled: true, reason, updatedBy });
  }

  async disable({ updatedBy = 'system' } = {}) {
    return this.setState({ enabled: false, reason: null, updatedBy });
  }

  formatMaintenanceNotice(t, state) {
    if (state?.reason) {
      return t('system.maintenance_active_reason', { reason: state.reason });
    }
    return t('system.maintenance_active');
  }
}

module.exports = new MaintenanceService();
module.exports.MaintenanceService = MaintenanceService;
module.exports.SETTING_KEY = SETTING_KEY;
