const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const MaintenanceService = require('../../services/system/MaintenanceService');
const { isSlashCommandInteraction, resolveHybridPrefix } = require('../../utils/discord/hybridCommand');
const emojis = require('../../config/emojis');
const logger = require('../../utils/core/logger');

const VALID_ACTIONS = new Set(['on', 'off', 'status']);

function parsePrefixInput(args = []) {
  const action = String(args[0] || 'status').toLowerCase();
  const reason = args.slice(1).join(' ').trim() || null;
  return { action, reason };
}

function formatStatusReply(interaction, state) {
  if (!state.enabled) {
    return `${emojis.statusOff} ${interaction.t('commands.admin.maintenance.status_off')}`;
  }

  const reason = state.reason || interaction.t('commands.admin.maintenance.no_reason');
  const updatedMs = state.updatedAt ? new Date(state.updatedAt).getTime() : NaN;
  if (Number.isFinite(updatedMs)) {
    return `${emojis.statusOn} ${interaction.t('commands.admin.maintenance.status_on', {
      reason,
      updatedAtUnix: Math.floor(updatedMs / 1000),
    })}`;
  }

  return `${emojis.statusOn} ${interaction.t('commands.admin.maintenance.status_on_no_time', { reason })}`;
}

async function refreshPresence(client) {
  if (!client?.isReady?.()) return;
  const { updatePresence } = require('../../events/ready');
  const shardId = client.shard?.ids?.[0] ?? 0;
  await updatePresence(client, shardId).catch(() => {});
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('maintenance')
    .setDescription('Bật/tắt chế độ bảo trì cho bot (chỉ dành cho Owner)')
    .addSubcommand((sub) =>
      sub
        .setName('on')
        .setDescription('Bật chế độ bảo trì')
        .addStringOption((option) =>
          option
            .setName('reason')
            .setDescription('Lý do bảo trì (không bắt buộc)')
            .setRequired(false)
            .setMaxLength(300)))
    .addSubcommand((sub) =>
      sub
        .setName('off')
        .setDescription('Tắt chế độ bảo trì'))
    .addSubcommand((sub) =>
      sub
        .setName('status')
        .setDescription('Xem trạng thái chế độ bảo trì hiện tại')),
  prefix: {
    name: 'maintenance',
    aliases: ['maintain', 'mt'],
    description: 'Bật/tắt chế độ bảo trì (Owner Only)',
    adminOnly: true,
    ownerOnly: true,
  },
  ownerOnly: true,
  cooldown: 2,

  async execute(interaction) {
    if (!MaintenanceService.isOwner(interaction.user.id)) {
      return interaction.reply({
        content: `${emojis.error} ${interaction.t('commands.admin.maintenance.owner_only')}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const isSlash = isSlashCommandInteraction(interaction);
    const ephemeralFlag = isSlash ? { flags: MessageFlags.Ephemeral } : {};

    let action;
    let reason = null;

    if (isSlash) {
      action = interaction.options.getSubcommand();
      reason = action === 'on' ? interaction.options.getString('reason') : null;
    } else {
      ({ action, reason } = parsePrefixInput(interaction.args));
      if (!VALID_ACTIONS.has(action)) {
        const prefix = await resolveHybridPrefix(interaction);
        return interaction.reply({
          content: `${emojis.error} ${interaction.t('commands.admin.maintenance.usage', { prefix })}`,
        });
      }
    }

    try {
      if (action === 'on') {
        const state = await MaintenanceService.enable({
          reason,
          updatedBy: interaction.user.id,
        });
        await refreshPresence(interaction.client);

        const content = state.reason
          ? `${emojis.success} ${interaction.t('commands.admin.maintenance.enabled_with_reason', { reason: state.reason })}`
          : `${emojis.success} ${interaction.t('commands.admin.maintenance.enabled')}`;

        return interaction.reply({ content, ...ephemeralFlag });
      }

      if (action === 'off') {
        const current = await MaintenanceService.getState({ bypassCache: true });
        if (!current.enabled) {
          return interaction.reply({
            content: `${emojis.info} ${interaction.t('commands.admin.maintenance.already_disabled')}`,
            ...ephemeralFlag,
          });
        }

        await MaintenanceService.disable({ updatedBy: interaction.user.id });
        await refreshPresence(interaction.client);

        return interaction.reply({
          content: `${emojis.success} ${interaction.t('commands.admin.maintenance.disabled')}`,
          ...ephemeralFlag,
        });
      }

      const state = await MaintenanceService.getState({ bypassCache: true });
      return interaction.reply({
        content: formatStatusReply(interaction, state),
        ...ephemeralFlag,
      });
    } catch (error) {
      logger.error('maintenance', 'Error in maintenance command:', error);
      return interaction.reply({
        content: `${emojis.error} ${interaction.t('commands.admin.maintenance.error')}`,
        ...ephemeralFlag,
      }).catch(() => {});
    }
  },
};
