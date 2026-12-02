const PrefixDB = require('../services/database/postgres/PrefixDB');
const { bindTranslator } = require('../handlers/commands/commandGuards');
const { getCachedGuildSettings } = require('../utils/guild/guildSettings.js');
const {
  notifyBlacklistedGuildAndLeave,
  notifyBlacklistedUser,
  shouldBlockGuild,
  shouldBlockUser,
} = require('../utils/discord/blacklistUtils');

const DEFAULT_LOCALE = 'vi';

async function ensureInteractionAllowed(interaction) {
  const blockedGuild = interaction.guild ? await shouldBlockGuild(interaction.guild) : null;
  if (blockedGuild) {
    await notifyBlacklistedGuildAndLeave(interaction.guild, blockedGuild.reason);
    return false;
  }

  const blockedUser = await shouldBlockUser(interaction.user);
  if (blockedUser) {
    await notifyBlacklistedUser(interaction.user, blockedUser.reason);
    return false;
  }

  return true;
}

async function resolveMessageContext(message) {
  const [guildSettings, blockedGuild, blockedUser] = await Promise.all([
    message.guildId ? getCachedGuildSettings(message.guildId) : Promise.resolve(null),
    shouldBlockGuild(message.guild),
    shouldBlockUser(message.author),
  ]);

  const locale = bindTranslator(message, guildSettings?.language || DEFAULT_LOCALE);

  return {
    blockedGuild,
    blockedUser,
    guildSettings,
    locale,
  };
}

/** Whether the message is addressed to the bot (mention or command prefix). */
async function isAddressedToBot(message) {
  if (message.mentions.users.has(message.client.user.id)) return true;
  const prefix = await PrefixDB.resolvePrefix(message.author.id, message.guildId);
  return message.content.toLowerCase().startsWith(prefix.toLowerCase());
}

async function ensureMessageAllowed(message, context) {
  if (context.blockedGuild) {
    await notifyBlacklistedGuildAndLeave(message.guild, context.blockedGuild.reason);
    return false;
  }

  if (context.blockedUser) {
    // Ordinary chat of a blacklisted user is ignored silently; the DM is only
    // sent when they actually try to use the bot.
    if (await isAddressedToBot(message)) {
      await notifyBlacklistedUser(message.author, context.blockedUser.reason);
    }
    return false;
  }

  return true;
}

module.exports = {
  bindTranslator,
  ensureInteractionAllowed,
  ensureMessageAllowed,
  resolveMessageContext,
};

