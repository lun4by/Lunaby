const GuildSettingsDB = require('../../services/database/postgres/GuildSettingsDB');
const TtlCache = require('../core/ttlCache');

/**
 * Guild settings are read on every message (language, level-up channel), so
 * they are cached. Writes through `updateGuildSettingsAndInvalidate` refresh
 * this shard at once; other shards pick the change up within the TTL.
 */
const cache = new TtlCache(60 * 1000);

function getCachedGuildSettings(guildId) {
  return cache.wrap(guildId, () => GuildSettingsDB.get(guildId));
}

async function getGuildLocale(guildId, fallbackLocale = 'vi') {
  return (await getCachedGuildSettings(guildId))?.language || fallbackLocale;
}

async function getGuildVoiceSettings(guildId, fallbackLocale = 'vi') {
  const settings = await getCachedGuildSettings(guildId);
  return {
    enabled: Boolean(settings?.voiceToggle?.isEnabled),
    locale: settings?.language || fallbackLocale,
    settings,
  };
}

function invalidateGuildSettingsCache(guildId) {
  if (guildId) cache.delete(guildId);
  else cache.clear();
}

async function updateGuildSettingsAndInvalidate(guildId, settings) {
  const saved = await GuildSettingsDB.update(guildId, settings);
  invalidateGuildSettingsCache(guildId);
  return saved;
}

module.exports = {
  getCachedGuildSettings,
  getGuildLocale,
  getGuildVoiceSettings,
  invalidateGuildSettingsCache,
  updateGuildSettingsAndInvalidate,
};
