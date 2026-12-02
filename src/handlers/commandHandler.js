const { MessageFlags } = require('discord.js');
const logger = require('../utils/core/logger.js');
const emojis = require('../config/emojis');
const { checkCommandAccess, resolveCommandLocale, setCommandCooldown } = require('./commands/commandGuards');
const { getCommandByName, getCommandsJson, loadCommands } = require('./commands/commandRegistry');
const CommandNoticeService = require('../services/system/CommandNoticeService');

/** Run a slash command after the shared access checks. */
async function handleCommand(interaction, client) {
  if (!client.commands.size) {
    logger.warn('command', 'Commands not loaded, reloading...');
    loadCommands(client);
  }

  const command = getCommandByName(client, interaction.commandName);
  if (!command) {
    logger.error('command', `No command found matching ${interaction.commandName}.`);
    return;
  }

  const commandName = command.data?.name || interaction.commandName;

  try {
    const locale = await resolveCommandLocale(interaction, interaction.guildId);
    logger.info(
      'command_usage',
      `[slash] [Server: ${interaction.guild?.name || 'DM'}] [Channel: ${interaction.channel?.name || 'N/A'}] `
      + `User ${interaction.user.tag} (${interaction.user.id}) used: /${commandName} (locale ${locale})`,
    );

    const access = await checkCommandAccess({
      target: interaction,
      command,
      commandName,
      user: interaction.user,
      member: interaction.member,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      deny: async (reasonKey, info) => {
        if (reasonKey === 'system.cooldown_wait') {
          await interaction.reply({ content: interaction.t(reasonKey, info), flags: MessageFlags.Ephemeral });
          setTimeout(() => interaction.deleteReply().catch(() => { }), info.remaining * 1000);
          return;
        }
        const prefixEmoji = reasonKey.startsWith('system.maintenance_active') ? emojis.warning : emojis.error;
        await interaction.reply({ content: `${prefixEmoji} ${interaction.t(reasonKey, info)}`, flags: MessageFlags.Ephemeral });
      },
    });
    if (!access) return;

    await command.execute(interaction);
    setCommandCooldown(interaction.user.id, commandName, access.cooldownSeconds);
    await CommandNoticeService.appendActiveNotice(interaction);
  } catch (error) {
    logger.error(
      'command',
      `Error executing command ${commandName} | replied=${interaction.replied} | deferred=${interaction.deferred}`,
      { userId: interaction.user?.id, guildId: interaction.guildId, channelId: interaction.channelId },
      error,
    );

    const message = typeof interaction.t === 'function'
      ? interaction.t('system.command_execution_failed')
      : 'Đã xảy ra lỗi khi thực hiện lệnh.';
    const payload = { content: `${emojis.error} ${message}`, flags: MessageFlags.Ephemeral };
    const respond = interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload);
    await respond.catch(() => { });
  }
}

module.exports = {
  loadCommands,
  handleCommand,
  getCommandsJson,
};
