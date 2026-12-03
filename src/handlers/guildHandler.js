const { invalidateGuildSettingsCache } = require('../utils/guild/guildSettings.js');
const BlacklistService = require('../services/user/BlacklistService');
const { notifyBlacklistedGuildAndLeave } = require('../utils/discord/blacklistUtils');
const logger = require('../utils/core/logger.js');
const BotSettingsDB = require('../services/database/postgres/BotSettingsDB');
const GuildSettingsDB = require('../services/database/postgres/GuildSettingsDB');
const PrefixDB = require('../services/database/postgres/PrefixDB');
const { hasChannelPermission } = require('../utils/discord/permissionUtils.js');
const {
  rememberGuildName,
  resolveGuildLogName,
  forgetGuildName,
  shouldLogGuildMembership,
} = require('../utils/guild/guildLogUtils');

const sendGlobalLog = async (client, message) => {
  const logChannelId = await BotSettingsDB.get('global_log_channel');
  if (!logChannelId) return;

  const logChannel = await client.channels.fetch(logChannelId).catch(() => null);
  if (logChannel?.isTextBased()) {
    await logChannel.send(message);
  }
};


async function removeGuildFromDB(guildId) {
  if (await GuildSettingsDB.deleteAllGuildData(guildId)) {
    logger.info('guild_deploy', `Deleted server data with ID: ${guildId} from the database`);
  }
  invalidateGuildSettingsCache(guildId);
  PrefixDB.forgetServer(guildId);
}


async function ensureGuildAllowed(guild) {
  const blacklistEntry = await BlacklistService.isGuildBlacklisted(guild.id);
  if (!blacklistEntry) {
    return true;
  }

  await notifyBlacklistedGuildAndLeave(guild, blacklistEntry.reason);
  return false;
}

function findDefaultChannel(guild) {
  try {
    const canSend = (channel) =>
      channel.type === 0 && hasChannelPermission(channel, guild.members.me, 'SendMessages');

    const hasPreferredName = (channel) => {
      const name = channel.name.toLowerCase();
      return name.includes('general') || name.includes('chung') || name.includes('welcome');
    };

    return guild.channels.cache.find((channel) => canSend(channel) && hasPreferredName(channel))
      || guild.channels.cache.find(canSend)
      || null;
  } catch (error) {
    logger.error('guild_deploy', `Error while finding default channel for guild ${guild.name}:`, error);
    return null;
  }
}

async function handleGuildLeave(guild) {
  // GuildDelete also fires when a guild goes unavailable during a Discord outage.
  // The bot is still in that guild, so its settings, warnings and XP must stay.
  if (guild.available === false) {
    logger.warn('guild_deploy', `Guild ${guild.id} became unavailable; keeping its data`);
    return;
  }

  const guildName = resolveGuildLogName(guild);
  if (shouldLogGuildMembership(guild)) {
    try {
      await sendGlobalLog(guild.client, `Bot rời khỏi guild: ${guildName} (${guild.id})`);
    } catch (error) {
      logger.error('guild_deploy', `Error sending guild leave log for ${guildName}:`, error);
    }
  }
  forgetGuildName(guild);
  await removeGuildFromDB(guild.id);
}

async function handleGuildJoin(guild) {
  const guildName = resolveGuildLogName(guild);
  if (shouldLogGuildMembership(guild)) {
    const memberCount = Number.isInteger(guild.memberCount) ? ` - ${guild.memberCount} members` : '';
    try {
      await sendGlobalLog(guild.client, `Bot tham gia guild mới: ${guildName} (${guild.id})${memberCount}`);
    } catch (error) {
      logger.error('guild_deploy', `Error sending guild join log for ${guildName}:`, error);
    }
  }

  try {
    if (!(await ensureGuildAllowed(guild))) {
      return;
    }

    // Slash commands are global, so a new guild has them right away.
    rememberGuildName(guild);

    const defaultChannel = findDefaultChannel(guild);
    if (defaultChannel) {
      await defaultChannel.send({
        content: `Xin chào! Lunaby đã sẵn sàng hỗ trợ server **${guild.name}**!\n`
          + 'Bạn có thể chat với mình bằng cách @Lunaby hoặc sử dụng các lệnh slash.\n'
          + 'Cảm ơn đã thêm mình vào server!',
      });
    }
  } catch (error) {
    logger.error('guild_deploy', `Error while processing new guild ${guild.name}:`, error);
  }
}

/** Leave every blacklisted guild this shard is in. */
async function leaveBlacklistedGuilds(client) {
  let left = 0;
  for (const guild of client.guilds.cache.values()) {
    if (!(await ensureGuildAllowed(guild))) left++;
  }
  if (left) logger.info('guild_deploy', `Left ${left} blacklisted guild(s)`);
  return left;
}

module.exports = {
  handleGuildJoin,
  handleGuildLeave,
  leaveBlacklistedGuilds,
};

