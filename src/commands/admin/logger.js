const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const logger = require('../../utils/core/logger');
const emojis = require('../../config/emojis.js');

const reply = (interaction, content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

module.exports = {
    data: new SlashCommandBuilder()
        .setName('logger')
        .setDescription('Quản lý cài đặt hệ thống ghi log (chỉ dành cho owner)')
        .addSubcommand(sub => sub.setName('status').setDescription('Xem trạng thái hiện tại của hệ thống ghi log'))
        .addSubcommand(sub => sub.setName('enable').setDescription('Bật hệ thống ghi log'))
        .addSubcommand(sub => sub.setName('disable').setDescription('Tắt hệ thống ghi log'))
        .addSubcommand(sub => sub.setName('level').setDescription('Đặt mức độ ghi log')
            .addStringOption(opt => opt.setName('level').setDescription('Mức độ ghi log').setRequired(true)
                .addChoices(
                    { name: 'Info - Thông tin chung', value: 'info' },
                    { name: 'Debug - Chi tiết nhất', value: 'debug' },
                    { name: 'Warning - Cảnh báo', value: 'warn' },
                    { name: 'Error - Lỗi', value: 'error' }
                )))
        .addSubcommand(sub => sub.setName('category').setDescription('Bật/tắt ghi log cho một danh mục')
            .addStringOption(opt => opt.setName('category').setDescription('Danh mục ghi log').setRequired(true)
                .addChoices(
                    { name: 'COMMAND - Xử lý lệnh', value: 'command' },
                    { name: 'COMMAND_USAGE - User dùng lệnh', value: 'command_usage' },
                    { name: 'MONGODB - Cơ sở dữ liệu MongoDB', value: 'mongodb' },
                    { name: 'MARIADB - Cơ sở dữ liệu MariaDB', value: 'mariadb' },
                    { name: 'SYSTEM - Hệ thống', value: 'system' },
                    { name: 'GUILD - Guild lifecycle/log', value: 'guild' },
                    { name: 'GUILD_EVENT - Guild event handler', value: 'guild_event' },
                    { name: 'GUILD_DEPLOY - Deploy command guild', value: 'guild_deploy' },
                    { name: 'CHAT - Trò chuyện', value: 'chat' },
                    { name: 'API - Gọi API', value: 'api' },
                    { name: 'AICORE - AI core', value: 'aicore' },
                    { name: 'MESSAGE_EVENT - Sự kiện message', value: 'message_event' }
                ))
            .addBooleanOption(opt => opt.setName('enabled').setDescription('Bật/tắt').setRequired(true)))
        .addSubcommand(sub => sub.setName('reset').setDescription('Khôi phục cài đặt ghi log về mặc định')),
    prefix: { name: 'logger', aliases: ['log'], description: 'Quản lý cài đặt hệ thống ghi log', adminOnly: true },
    cooldown: 5,

    async execute(interaction) {
        if (interaction.user.id !== process.env.OWNER_ID?.trim()) {
            return reply(interaction, interaction.t('commands.admin.logger.owner_only'));
        }

        const sub = interaction.options.getSubcommand() || 'status';

        if (sub === 'status') {
            const config = logger.getConfig();
            const cats = Object.entries(config.categories).map(([k, v]) => `${k}: ${v ? emojis.success : emojis.error}`).join('\n');
            const statusText = config.enabled ? interaction.t('commands.admin.logger.enabled_status') : interaction.t('commands.admin.logger.disabled_status');
            const timeText = config.showTimestamp ? emojis.success : emojis.error;

            return reply(interaction, interaction.t('commands.admin.logger.status_title', {
                status: statusText,
                level: config.level.toUpperCase(),
                time: timeText,
                categories: cats
            }));
        }

        if (sub === 'enable') { logger.setEnabled(true); return reply(interaction, interaction.t('commands.admin.logger.enabled')); }
        if (sub === 'disable') { logger.setEnabled(false); return reply(interaction, interaction.t('commands.admin.logger.disabled')); }

        if (sub === 'level') {
            const level = interaction.options.getString('level')?.toLowerCase();
            if (!level || !['info', 'debug', 'warn', 'error'].includes(level)) {
                return reply(interaction, `${emojis.error} Level không hợp lệ (info, debug, warn, error).`);
            }
            logger.setLevel(level);
            return reply(interaction, interaction.t('commands.admin.logger.set_level', { level: level.toUpperCase() }));
        }

        if (sub === 'category') {
            const category = interaction.options.getString('category')?.toLowerCase();
            const enabled = interaction.options.getBoolean('enabled');
            if (!category || typeof enabled !== 'boolean') {
                return reply(interaction, `${emojis.error} Vui lòng cung cấp danh mục và trạng thái (true/false).`);
            }
            logger.setCategoryEnabled(category, enabled);
            const msg = enabled ? interaction.t('commands.admin.logger.set_category_on', { category }) : interaction.t('commands.admin.logger.set_category_off', { category });
            return reply(interaction, msg);
        }

        if (sub === 'reset') { logger.resetConfig(); return reply(interaction, interaction.t('commands.admin.logger.reset')); }
    },
};