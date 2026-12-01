const LevelDB = require('../database/maria/LevelDB');
const logger = require('../../utils/core/logger');

const CooldownStore = require('../system/CooldownStore');

const COOLDOWN_MS = 60000;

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
  /**
   * Start the user's XP cooldown in one atomic step; false while it is still
   * running, on any shard when Redis is configured.
   */
  tryStartCooldown(userId) {
    return CooldownStore.acquire(`xp:${userId}`, COOLDOWN_MS);
  }

  async addXP(message) {
    if (message.author.bot || !message.guild) return null;
    if (message.content.startsWith('!') || message.content.startsWith('/')) return null;

    // Taken before the write so a burst of messages cannot double-count.
    if (!(await this.tryStartCooldown(message.author.id))) return null;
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
