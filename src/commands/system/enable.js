const {SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags} = require('discord.js');
const CommandToggleDB = require('../../services/database/postgres/CommandToggleDB');
const enabledUtil = require('../../utils/guild/enabledUtil');
const logger = require('../../utils/core/logger');
const emojis = require('../../config/emojis.js');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('enable')
        .setDescription('Bật một lệnh hoặc nhiều lệnh trong kênh')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
        .addStringOption(opt => opt.setName('commands').setDescription('Tên lệnh cần bật (cách nhau bằng dấu phẩy) hoặc "all"').setRequired(true))
        .addChannelOption(opt => opt.setName('channel').setDescription('Kênh (mặc định: kênh hiện tại)').addChannelTypes(ChannelType.GuildText)),
    prefix: { name: 'enable', aliases: ['en'], description: 'Bật lệnh' },
    cooldown: 5,

    async execute(interaction) {
        try {
            const channel = interaction.options.getChannel('channel') || interaction.channel;
            const commandsStr = (interaction.options.getString('commands') || '').toLowerCase().trim();

            const guildId = interaction.guildId;
            const channelId = channel.id;

            if (!commandsStr) {
                const embed = await enabledUtil.createEmbed(interaction, channel, guildId, channelId);
                return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
            }

            const commands = commandsStr.split(/[\s,]+/).map(c => c.trim()).filter(Boolean);

            if (commands.includes('all')) {
                await CommandToggleDB.enableAllCommands(guildId, channelId);
                return interaction.reply({
                    content: `${emojis.success} ${interaction.t('commands.enable.all_success', { channelId })}`,
                    flags: MessageFlags.Ephemeral
                });
            }

            let validCommands = [];

            for (const cmd of commands) {
                if (interaction.client.commands.has(cmd)) {
                    if (cmd !== 'disable' && cmd !== 'enable') {
                        await CommandToggleDB.enableCommand(guildId, channelId, cmd);
                        validCommands.push(cmd);
                    }
                }
            }

            if (validCommands.length === 0) {
                return interaction.reply({ content: `${emojis.error} ${interaction.t('commands.enable.invalid_cmds')}`, flags: MessageFlags.Ephemeral });
            }

            const embed = await enabledUtil.createEmbed(interaction, channel, guildId, channelId);
            return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });

        } catch (error) {
            logger.error('command', 'Error in enable command:', error);
            return interaction.reply({ content: `${emojis.error} ${interaction.t('system.error_occurred')}`, flags: MessageFlags.Ephemeral });
        }
    },
};
