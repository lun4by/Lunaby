const PrefixDB = require('../services/database/postgres/PrefixDB');
const logger = require('../utils/core/logger');
const emojis = require('../config/emojis');
const { checkCommandAccess, resolveCommandLocale, setCommandCooldown } = require('./commands/commandGuards');
const { findCommandByPrefix } = require('./commands/commandRegistry');
const { PseudoInteraction } = require('./commands/prefixCommandRuntime');
const CommandNoticeService = require('../services/system/CommandNoticeService');

/** Run a prefix command (`l.help`). Returns true when the message was a command. */
async function handlePrefixMessage(message, client) {
  if (message.author.bot) return false;

  const prefix = await PrefixDB.resolvePrefix(message.author.id, message.guild?.id);
  if (!message.content.toLowerCase().startsWith(prefix.toLowerCase())) return false;

  const args = message.content.slice(prefix.length).trim().split(/\s+/).filter(Boolean);
  if (!args.length) return false;

  const commandName = args.shift().toLowerCase();
  const command = findCommandByPrefix(client, commandName);
  if (!command) return false;

  const resolvedCommandName = command.data?.name || commandName;
  if (typeof message.t !== 'function') {
    await resolveCommandLocale(message, message.guildId);
  }

  try {
    logger.info(
      'command_usage',
      `[prefix] [Server: ${message.guild?.name || 'DM'}] [Channel: ${message.channel?.name || 'N/A'}] `
      + `User ${message.author.tag} (${message.author.id}) used: ${prefix}${commandName}`,
    );

    const access = await checkCommandAccess({
      target: message,
      command,
      commandName: resolvedCommandName,
      user: message.author,
      member: message.member,
      guildId: message.guildId,
      channelId: message.channelId,
      deny: async (reasonKey, info) => {
        if (reasonKey === 'system.cooldown_wait') {
          const reply = await message.reply(message.t(reasonKey, info)).catch(() => null);
          if (reply) setTimeout(() => reply.delete().catch(() => { }), info.remaining * 1000);
          return;
        }
        const prefixEmoji = reasonKey.startsWith('system.maintenance_active') ? emojis.warning : emojis.error;
        await message.reply(`${prefixEmoji} ${message.t(reasonKey, info)}`).catch(() => { });
      },
    });
    if (!access) return true;

    const interaction = new PseudoInteraction(message, commandName, args, command);
    await command.execute(interaction);

    setCommandCooldown(message.author.id, resolvedCommandName, access.cooldownSeconds);
    await CommandNoticeService.appendActiveNotice(interaction);
  } catch (error) {
    logger.error('prefix', `Error executing prefix command ${resolvedCommandName}:`, error);
    await message.reply(`${emojis.error} ${message.t('system.command_execution_failed')}`).catch(() => { });
  }

  return true;
}

module.exports = { handlePrefixMessage };
