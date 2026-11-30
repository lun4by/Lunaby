const { REST, Routes } = require('discord.js');
const { invalidateGuildSettingsCache } = require('../utils/guild/guildSettings.js');
const { getCommandsJson, loadCommands } = require('./commandHandler');
const BlacklistService = require('../services/user/BlacklistService');
const { notifyBlacklistedGuildAndLeave } = require('../utils/discord/blacklistUtils');
const logger = require('../utils/core/logger.js');
const BotSettingsDB = require('../services/database/maria/BotSettingsDB');
const GuildSettingsDB = require('../services/database/maria/GuildSettingsDB');
const PrefixDB = require('../services/database/maria/PrefixDB');
const { hasChannelPermission } = require('../utils/discord/permissionUtils.js');
const {
  rememberGuildName,
  resolveGuildLogName,
  forgetGuildName,
  shouldLogGuildMembership,
} = require('../utils/guild/guildLogUtils');

const guildCommandDeployDelayMs = 1000;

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
    logger.info('guild_deploy', `Deleted server data with ID: ${guildId} from MariaDB`);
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

function resolveCommandsToRegister(client, commands) {
  return commands?.length ? commands : getCommandsJson(client);
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function deployCommandsToGuild(guildId, existingCommands = null, client = null) {
  const token = process.env.DISCORD_TOKEN;
  const clientId = process.env.CLIENT_ID;

  if (!token) throw new Error('DISCORD_TOKEN is not configured');
  if (!clientId) throw new Error('CLIENT_ID is not configured');

  const commands = existingCommands || (client ? getCommandsJson(client) : []);
  if (!commands?.length) {
    logger.warn('guild', `No commands to deploy for guild ID: ${guildId}`);
    return [];
  }

  try {
    const rest = new REST({ version: '10' }).setToken(token);
    logger.info('guild_deploy', `Deploying ${commands.length} commands for guild ${guildId}...`);

    const data = await rest.put(
      Routes.applicationGuildCommands(clientId, guildId),
      { body: commands }
    );

    logger.info('guild_deploy', `Deploy succeeded: ${data.length} commands for guild ${guildId}`);

    if (data.length !== commands.length) {
      logger.warn('guild_deploy', `Deployed command count (${commands.length}) differs from Discord confirmed count (${data.length})`);
    }

    return data;
  } catch (error) {
    logger.error('guild_deploy', `Error deploying commands for guild ${guildId}:`, error);
    throw error;
  }
}

async function handleGuildJoin(guild, commands) {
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

    rememberGuildName(guild);
    const commandsToRegister = resolveCommandsToRegister(guild.client, commands);
    if (!commandsToRegister?.length) {
      logger.error('guild_deploy', `No commands to deploy for server ${guild.name}`);
      return;
    }

    await deployCommandsToGuild(guild.id, commandsToRegister, guild.client);

    const defaultChannel = findDefaultChannel(guild);
    if (defaultChannel) {
      await defaultChannel.send({
        content: `Xin chào! Lunaby đã sẵn sàng hỗ trợ server **${guild.name}**!\n`
          + 'Bạn có thể chat với mình bằng cách @Luna hoặc sử dụng các lệnh slash.\n'
          + 'Cảm ơn đã thêm mình vào server!',
      });
    }
  } catch (error) {
    logger.error('guild_deploy', `Error while processing new guild ${guild.name}:`, error);
  }
}

async function syncAllGuilds(client, commands = null) {
  logger.info('guild_deploy', 'Starting synchronization for all guilds...');

  try {
    if (!commands && (!client.commands || client.commands.size === 0)) {
      loadCommands(client);
    }

    const guilds = client.guilds.cache;
    if (guilds.size === 0) {
      logger.warn('guild_deploy', 'No guilds found. The bot has not been added to any server yet.');
      return;
    }

    const commandsToRegister = resolveCommandsToRegister(client, commands);
    if (!commandsToRegister?.length) {
      logger.error('guild_deploy', 'No commands to deploy!');
      return;
    }

    let deployCount = 0;
    let deployErrors = 0;

    for (const guild of guilds.values()) {
      if (!(await ensureGuildAllowed(guild))) {
        continue;
      }

      try {
        await deployCommandsToGuild(guild.id, commandsToRegister, client);
        deployCount++;
        await sleep(guildCommandDeployDelayMs);
      } catch (error) {
        deployErrors++;
        logger.error('guild_deploy', `Error deploying commands for guild ${guild.name}:`, error.message);
      }
    }

    logger.info('guild_deploy', `Synchronization completed: Deploy ${deployCount}/${guilds.size}${deployErrors > 0 ? `, Errors: ${deployErrors}` : ''}`);

  } catch (error) {
    logger.error('guild_deploy', 'Critical error while syncing guilds:', error);
    throw error;
  }
}

module.exports = {
  handleGuildJoin,
  handleGuildLeave,
  deployCommandsToGuild,
  syncAllGuilds,
};

