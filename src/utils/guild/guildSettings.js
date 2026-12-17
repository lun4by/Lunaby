const GuildSettingsDB = require('../../services/database/postgres/GuildSettingsDB');
const TtlCache = require('../core/ttlCache');

/**
 * Cấu hình guild được đọc ở mọi tin nhắn (ngôn ngữ, channel thông báo level-up) nên được cache.
 * Ghi qua `updateGuildSettingsAndInvalidate` sẽ làm mới shard hiện tại ngay; các shard khác cập nhật theo TTL.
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
