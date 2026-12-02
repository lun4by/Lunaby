const LevelDB = require('../database/postgres/LevelDB');
const logger = require('../../utils/core/logger');

const COOLDOWN_MS = 60000;
const MAX_COOLDOWN_ENTRIES = 50000;

/** Total XP needed to reach `level` (level 1 starts at 0). */
function totalXPForLevel(level) {
  return level <= 1 ? 0 : 150 * level * (level - 1);
}

/** XP needed to go from `level` to `level + 1`. */
function xpToNextLevel(level) {
  return 300 * level;
}

/** One level per gain at most, as before. */
function levelAfterGain(xp, level) {
  return xp >= totalXPForLevel(level + 1) ? level + 1 : level;
}

class XPService {
  constructor() {
    // userId -> time the next XP gain is allowed. One map instead of a timer per user.
    this.cooldowns = new Map();
  }

  isOnCooldown(userId, now = Date.now()) {
    const until = this.cooldowns.get(userId);
    if (until === undefined) return false;
    if (until > now) return true;
    this.cooldowns.delete(userId);
    return false;
  }

  addCooldown(userId, now = Date.now()) {
    if (this.cooldowns.size >= MAX_COOLDOWN_ENTRIES) {
      for (const [id, until] of this.cooldowns) {
        if (until <= now) this.cooldowns.delete(id);
      }
    }
    this.cooldowns.set(userId, now + COOLDOWN_MS);
  }

  async addXP(message) {
    if (message.author.bot || !message.guild) return null;
    if (message.content.startsWith('!') || message.content.startsWith('/')) return null;
    if (this.isOnCooldown(message.author.id)) return null;

    // Set before the write so a burst of messages cannot double-count.
    this.addCooldown(message.author.id);
    const xpGained = Math.floor(Math.random() * 10) + 15;

    try {
      const { xp, level, previousLevel } = await LevelDB.addXP(message.guild.id, message.author.id, xpGained, levelAfterGain);
      return { xpAdded: true, xpGained, totalXP: xp, level, leveledUp: level > previousLevel, previousLevel };
    } catch (error) {
      logger.error('xp', 'Error while adding XP:', error);
      return null;
    }
  }

  async getUserXP(guildId, userId) {
    const { xp, level } = await LevelDB.getUserXP(guildId, userId);
    const currentLevelXP = xp - totalXPForLevel(level);
    const maxLevelXP = xpToNextLevel(level);

    return {
      xp,
      level,
      currentLevelXP,
      maxLevelXP,
      percentage: Math.round((currentLevelXP / maxLevelXP) * 100),
    };
  }

  getLeaderboard(guildId, limit = 10) {
    return LevelDB.getGuildLeaderboard(guildId, limit);
  }

  getUserRank(guildId, userId) {
    return LevelDB.getUserRank(guildId, userId);
  }
}

module.exports = new XPService();
module.exports.totalXPForLevel = totalXPForLevel;
module.exports.levelAfterGain = levelAfterGain;
