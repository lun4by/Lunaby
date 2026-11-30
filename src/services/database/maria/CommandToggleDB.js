const maria = require('./client');
const logger = require('../../../utils/core/logger');
const TtlCache = require('../../../utils/core/ttlCache');

/**
 * Commands disabled per channel. Checked on every command, so the disabled set
 * of each channel is cached and refreshed when this shard changes it.
 */
class CommandToggleDB {
  constructor() {
    this.cache = new TtlCache(60 * 1000);
  }

  key(guildId, channelId) {
    return `${guildId}:${channelId}`;
  }

  async getDisabledSet(guildId, channelId) {
    return this.cache.wrap(this.key(guildId, channelId), async () => {
      try {
        const rows = await maria.query(
          'SELECT command_name FROM command_toggles WHERE guild_id = ? AND channel_id = ?',
          [guildId, channelId]
        );
        return new Set(rows.map((row) => row.command_name));
      } catch (error) {
        logger.error('mariadb', 'Error getting disabled commands:', error);
        return new Set();
      }
    });
  }

  async getDisabledCommands(guildId, channelId) {
    return [...await this.getDisabledSet(guildId, channelId)];
  }

  async isCommandDisabled(guildId, channelId, commandName) {
    return (await this.getDisabledSet(guildId, channelId)).has(commandName);
  }

  async disableCommands(guildId, channelId, commandNames, userId) {
    if (!commandNames.length) return true;
    try {
      await maria.query(
        `INSERT IGNORE INTO command_toggles (guild_id, channel_id, command_name, updated_by)
         VALUES ${commandNames.map(() => '(?, ?, ?, ?)').join(', ')}`,
        commandNames.flatMap((name) => [guildId, channelId, name, userId])
      );
      return true;
    } catch (error) {
      logger.error('mariadb', 'Error disabling commands:', error);
      return false;
    } finally {
      this.cache.delete(this.key(guildId, channelId));
    }
  }

  async enableCommand(guildId, channelId, commandName) {
    try {
      await maria.query(
        'DELETE FROM command_toggles WHERE guild_id = ? AND channel_id = ? AND command_name = ?',
        [guildId, channelId, commandName]
      );
      return true;
    } catch (error) {
      logger.error('mariadb', 'Error enabling command:', error);
      return false;
    } finally {
      this.cache.delete(this.key(guildId, channelId));
    }
  }

  async enableAllCommands(guildId, channelId) {
    try {
      await maria.query('DELETE FROM command_toggles WHERE guild_id = ? AND channel_id = ?', [guildId, channelId]);
      return true;
    } catch (error) {
      logger.error('mariadb', 'Error enabling all commands:', error);
      return false;
    } finally {
      this.cache.delete(this.key(guildId, channelId));
    }
  }
}

module.exports = new CommandToggleDB();
