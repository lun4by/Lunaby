const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const ModerationDB = require('../../services/database/postgres/ModerationDB');
const { resolveHybridPrefix } = require('../../utils/discord/hybridCommand.js');
const logger = require('../../utils/core/logger');
const emojis = require('../../config/emojis.js');
const prompts = require('../../config/prompts.js');
const { hasMemberPermission } = require('../../utils/discord/permissionUtils.js');
const { createEmbed } = require('../../utils/discord/builderFactory');

const { generateModMessage } = require('../../utils/moderation/modUtils.js');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('clearwarnings')
        .setDescription('Xóa cảnh cáo của một thành viên')
        .addUserOption((option) =>
            option.setName('user').setDescription('Thành viên cần xóa cảnh cáo').setRequired(true),
        )
        .addStringOption((option) =>
            option
                .setName('type')
                .setDescription('Loại xóa cảnh cáo')
                .setRequired(true)
                .addChoices({ name: 'Tất cả', value: 'all' }, { name: 'Mới nhất', value: 'latest' }),
        )
        .addStringOption((option) =>
            option.setName('reason').setDescription('Lý do xóa cảnh cáo').setRequired(false),
        )
        .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
    prefix: { name: 'clearwarnings', aliases: ['cw'], description: 'Xóa cảnh cáo' },
    cooldown: 5,

    async execute(interaction) {
        if (!hasMemberPermission(interaction.member, PermissionFlagsBits.ModerateMembers)) {
            return interaction.reply({
                content: `${emojis.error} ${interaction.t('system.no_permission')}`,
                flags: MessageFlags.Ephemeral,
            });
        }

        const targetUser = interaction.options.getUser('user');
        const type = interaction.options.getString('type');
        const reason = interaction.options.getString('reason') || interaction.t('commands.moderation_common.no_reason');

        if (!targetUser || !type) {
            const prefix = await resolveHybridPrefix(interaction);
            return (interaction.message || interaction).reply({ content: interaction.t('commands.clearwarnings.usage', { prefix }) });
        }

        await interaction.deferReply();

        try {
            const warningCount = await ModerationDB.getWarningCount(
                interaction.guild.id,
                targetUser.id
            );

            if (warningCount === 0) {
                return interaction.editReply({
                    content: `${emojis.success} ${interaction.t('commands.moderation_common.no_warnings')}`,
                });
            }

            let deletedCount = 0;

            if (type === 'all') {
                deletedCount = await ModerationDB.clearAllWarnings(
                    interaction.guild.id,
                    targetUser.id
                );
            } else if (type === 'latest') {
                deletedCount = await ModerationDB.clearLatestWarning(
                    interaction.guild.id,
                    targetUser.id
                );
            }

            await ModerationDB.addModLog(
                interaction.guild.id,
                targetUser.id,
                interaction.user.id,
                'clearwarnings',
                { reason, count: deletedCount }
            );

            const aiResponsePromise = generateModMessage(interaction, 'clearwarnings', { type: type === 'all' ? interaction.t('commands.clearwarnings.type_all') : interaction.t('commands.clearwarnings.type_latest'), username: targetUser.username, reason, deletedCount });

            const aiResponse = await aiResponsePromise;
            await interaction.editReply({
                content: aiResponse || `${emojis.success} ${interaction.t('commands.clearwarnings.success_fallback', { count: deletedCount, tag: targetUser.tag })}`,
            });

            try {
                const typeCap = type === 'all' ? interaction.t('commands.clearwarnings.type_all_cap') : interaction.t('commands.clearwarnings.type_latest_cap');
                const dmEmbed = createEmbed()
                    .setColor(0x00ff00)
                    .setTitle(interaction.t('commands.clearwarnings.dm_title', { guild: interaction.guild.name }))
                    .setDescription(interaction.t('commands.clearwarnings.dm_desc', { typeCap, count: deletedCount, reason }))
                    .setFooter({
                        text: interaction.t('commands.clearwarnings.dm_footer', { user: interaction.user.tag }),
                    })
                    .setTimestamp();

                await targetUser.send({ embeds: [dmEmbed] });
            } catch (error) {
                logger.error('moderation', `Failed to send DM to ${targetUser.tag}`);
            }
        } catch (error) {
            logger.error('moderation', 'Error clearing member warnings:', error);
            await interaction.editReply({
                content: `${emojis.error} ${interaction.t('commands.clearwarnings.error_clearwarnings', { error: error.message })}`,
                flags: MessageFlags.Ephemeral,
            });
        }
    },
};
