const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const ConversationService = require('../../services/ai/ConversationService.js');
const { logModAction } = require('../../utils/moderation/modUtils.js');
const { sendModLog, createModActionEmbed } = require('../../utils/moderation/modLogUtils.js');
const { hasMemberPermission } = require('../../utils/discord/permissionUtils.js');
const { resolveHybridPrefix } = require('../../utils/discord/hybridCommand.js');
const logger = require('../../utils/core/logger.js');
const emojis = require('../../config/emojis.js');
const prompts = require('../../config/prompts.js');
const { createEmbed } = require('../../utils/discord/builderFactory');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('ban')
        .setDescription('Cấm một người dùng khỏi server')
        .addUserOption((option) =>
            option.setName('user').setDescription('Người dùng cần cấm').setRequired(true),
        )
        .addStringOption((option) =>
            option.setName('reason').setDescription('Lý do cấm').setRequired(false),
        )
        .addIntegerOption((option) =>
            option
                .setName('days')
                .setDescription('Số ngày tin nhắn cần xóa (0-7)')
                .setMinValue(0)
                .setMaxValue(7)
                .setRequired(false),
        )
        .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),
    prefix: { name: 'ban', aliases: ['cấm'], description: 'Cấm người dùng' },
    cooldown: 5,

    async execute(interaction) {
        if (!hasMemberPermission(interaction.member, PermissionFlagsBits.BanMembers)) {
            return interaction.reply({
                content: `${emojis.error} ${interaction.t('system.no_permission')}`,
                flags: MessageFlags.Ephemeral,
            });
        }

        const targetUser = interaction.options.getUser('user');
        const reason =
            interaction.options.getString('reason') ||
            interaction.t('commands.moderation_common.no_reason');
        const deleteMessageDays = interaction.options.getInteger('days') ?? 1;

        if (!targetUser) {
            const prefix = await resolveHybridPrefix(interaction);
            return (interaction.message || interaction).reply({ content: interaction.t('commands.ban.usage', { prefix }) });
        }

        const targetMember = interaction.options.getMember('user')
            || interaction.guild?.members?.cache?.get(targetUser.id)
            || await interaction.guild?.members?.fetch(targetUser.id).catch(() => null);

        if (targetMember) {
            const callerHighest = interaction.member?.roles?.highest?.position;
            const targetHighest = targetMember.roles?.highest?.position;
            const isHigherOrEqual = typeof callerHighest === 'number' && typeof targetHighest === 'number'
                && targetHighest >= callerHighest
                && interaction.user.id !== interaction.guild?.ownerId;

            if (!targetMember.bannable || isHigherOrEqual) {
                return interaction.reply({
                    content: `${emojis.error} ${interaction.t('commands.moderation_common.cant_action_higher_role')}`,
                    flags: MessageFlags.Ephemeral,
                });
            }
        }

        await interaction.deferReply();

        try {
            const prompt = prompts.moderation.ban
                .replace('${username}', targetUser.username)
                .replace('${reason}', reason);
            const aiResponsePromise = ConversationService.getOneTimeCompletion(prompt);

            try {
                const dmEmbed = createEmbed()
                    .setColor(0xff0000)
                    .setTitle(interaction.t('commands.ban.dm_title', { guild: interaction.guild.name }))
                    .setDescription(interaction.t('commands.moderation_common.dm_reason', { reason }))
                    .setFooter({
                        text: interaction.t('commands.ban.dm_footer'),
                    })
                    .setTimestamp();

                await targetUser.send({ embeds: [dmEmbed] });
            } catch (_) {
                logger.debug('moderation', `Unable to send DM to ${targetUser.tag}`);
            }

            await interaction.guild.members.ban(targetUser, {
                deleteMessageSeconds: deleteMessageDays * 86400,
                reason: interaction.t('commands.moderation_common.audit_log_reason', { reason, user: interaction.user.tag }),
            });

            await logModAction({
                guildId: interaction.guild.id,
                targetId: targetUser.id,
                moderatorId: interaction.user.id,
                action: 'ban',
                reason: reason,
            });

            const aiResponse = await aiResponsePromise;
            await interaction.editReply({
                content: aiResponse || `${emojis.success} ${interaction.t('commands.ban.success_fallback', { tag: targetUser.tag })}`,
            });

            const logEmbed = createModActionEmbed({
                title: interaction.t('commands.ban.log_title'),
                description: interaction.t('commands.ban.log_desc', { tag: targetUser.tag, days: deleteMessageDays }),
                color: 0xff0000,
                fields: [
                    { name: interaction.t('commands.moderation_common.log_field_user'), value: `${targetUser.tag}`, inline: true },
                    { name: interaction.t('commands.moderation_common.log_field_id'), value: targetUser.id, inline: true },
                    { name: interaction.t('commands.moderation_common.log_field_mod'), value: `${interaction.user.tag} (<@${interaction.user.id}>)`, inline: true },
                    { name: interaction.t('commands.moderation_common.log_field_reason'), value: reason, inline: false },
                    { name: interaction.t('commands.moderation_common.log_field_time'), value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false }
                ],
                footer: interaction.t('commands.moderation_common.log_footer', { guild: interaction.guild.name }),
            });

            await sendModLog(interaction.guild, logEmbed, true);
        } catch (error) {
            logger.error('moderation', `Error while banning ${targetUser.tag}: ${error.message}`);
            await interaction.editReply({
                content: `${emojis.error} ${interaction.t('commands.ban.error_ban', { error: error.message })}`,
            });
        }
    },
};
