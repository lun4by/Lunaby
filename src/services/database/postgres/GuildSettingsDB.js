const db = require('./client');
const logger = require('../../../utils/core/logger');

/** Dotted setting key -> guild_settings column. Only these can be written. */
const FIELD_MAP = {
  'prefix': 'prefix',
  'xp.isActive': 'xp_active',
  'xp.exceptions': 'xp_exceptions',
  'settings.levelUpNotifications': 'level_up_notifications',
  'settings.levelUpChannel': 'level_up_channel',
  'settings.useEmbeds': 'use_embeds',
  'greeter.welcome.isEnabled': 'welcome_enabled',
  'greeter.welcome.channel': 'welcome_channel',
  'greeter.welcome.message': 'welcome_message',
  'greeter.leaving.isEnabled': 'leaving_enabled',
  'greeter.leaving.channel': 'leaving_channel',
  'greeter.leaving.message': 'leaving_message',
  'voiceToggle.isEnabled': 'voice_toggle_enabled',
  'roles.muted': 'muted_role',
  'channels.suggest': 'suggest_channel',
  'channels.voteLog': 'vote_log_channel',
  'language': 'language',
};

/** Tables holding data that belongs to one guild only. */
const GUILD_SCOPED_TABLES = [
  'guild_settings', 'server_prefixes', 'command_toggles',
  'mod_settings', 'mod_warnings', 'mod_logs',
  'user_levels', 'lvoice_config', 'lvoice_active',
];

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function defaultGuildSettings(guildId) {
  return {
    _id: guildId,
    prefix: null,
    xp: { isActive: false, exceptions: [] },
    greeter: {
      welcome: { isEnabled: false, channel: null, message: null },
      leaving: { isEnabled: false, channel: null, message: null },
    },
    voiceToggle: { isEnabled: false },
    roles: { muted: null },
    channels: { suggest: null, voteLog: null },
    settings: { levelUpNotifications: true, levelUpChannel: null, useEmbeds: true },
    language: 'vi',
  };
}

function mapRow(row) {
  return {
    _id: row.guild_id,
    prefix: row.prefix,
    xp: { isActive: !!row.xp_active, exceptions: parseJsonArray(row.xp_exceptions) },
    greeter: {
      welcome: { isEnabled: !!row.welcome_enabled, channel: row.welcome_channel, message: row.welcome_message },
      leaving: { isEnabled: !!row.leaving_enabled, channel: row.leaving_channel, message: row.leaving_message },
    },
    voiceToggle: { isEnabled: !!row.voice_toggle_enabled },
    roles: { muted: row.muted_role },
    channels: { suggest: row.suggest_channel, voteLog: row.vote_log_channel },
    settings: {
      levelUpNotifications: !!row.level_up_notifications,
      levelUpChannel: row.level_up_channel,
      useEmbeds: !!row.use_embeds,
    },
    language: row.language || 'vi',
  };
}

class GuildSettingsDB {
  /** Settings for a guild; defaults when the guild never saved any (no row is created on read). */
  async get(guildId) {
    try {
      const [row] = await db.query('SELECT * FROM guild_settings WHERE guild_id = ? LIMIT 1', [guildId]);
      return row ? mapRow(row) : defaultGuildSettings(guildId);
    } catch (error) {
      logger.error('postgres', `Error getting guild settings for ${guildId}:`, error);
      return defaultGuildSettings(guildId);
    }
  }

  /** Upsert the given dotted keys in one statement. Unknown keys are ignored. */
  async update(guildId, updateData) {
    const columns = [];
    const values = [];

    for (const [key, value] of Object.entries(updateData || {})) {
      const column = FIELD_MAP[key];
      if (!column) continue;
      columns.push(column);
      values.push(column === 'xp_exceptions' ? JSON.stringify(value) : value);
    }

    if (!columns.length) return true;

    try {
      await db.query(
        `INSERT INTO guild_settings (guild_id, ${columns.join(', ')})
         VALUES (?, ${columns.map(() => '?').join(', ')})
         ON CONFLICT (guild_id) DO UPDATE SET ${columns.map((column) => `${column} = EXCLUDED.${column}`).join(', ')}`,
        [guildId, ...values]
      );
      return true;
    } catch (error) {
      logger.error('postgres', `Error updating guild settings for ${guildId}:`, error);
      return false;
    }
  }

  /** Guild id -> vote log channel id, for every guild that set one. */
  async getVoteLogChannels() {
    try {
      const rows = await db.query(
        'SELECT guild_id, vote_log_channel FROM guild_settings WHERE vote_log_channel IS NOT NULL'
      );
      return new Map(rows.map((row) => [row.guild_id, row.vote_log_channel]));
    } catch (error) {
      logger.error('postgres', 'Error getting vote log channels:', error);
      return new Map();
    }
  }

  /** Remove everything stored for a guild, atomically. */
  async deleteAllGuildData(guildId) {
    try {
      await db.transaction(async (conn) => {
        for (const table of GUILD_SCOPED_TABLES) {
          await conn.query(`DELETE FROM ${table} WHERE guild_id = ?`, [guildId]);
        }
      });
      return true;
    } catch (error) {
      logger.error('postgres', `Error deleting guild data for ${guildId}:`, error);
      return false;
    }
  }
}

module.exports = new GuildSettingsDB();
module.exports.defaultGuildSettings = defaultGuildSettings;
