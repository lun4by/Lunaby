const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const XPService = require('../../services/user/XPService');
const { ordinalize } = require('../../utils/text/string.js');
const { generateLeaderboardCard } = require('../../services/canvas/leaderboardCanvas');
const logger = require('../../utils/core/logger');
const emojis = require('../../config/emojis');
const { createEmbed } = require('../../utils/discord/builderFactory');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('leaderboard')
    .setDescription('Hiển thị bảng xếp hạng XP của server'),
  prefix: { name: 'leaderboard', aliases: ['lb'], description: 'Xem bảng xếp hạng' },
  cooldown: 5,

  async execute(interaction) {
    if (!interaction.guild) {
      return interaction.reply({
        content: `${emojis.error} ${interaction.t('commands.leave.guild_only')}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply();

    try {
      const leaderboard = await XPService.getLeaderboard(interaction.guild.id, 10);

      if (leaderboard.length === 0) {
        const embed = createEmbed()
          .setColor('#FF0000')
          .setDescription(interaction.t('commands.leaderboard.no_data'));
        return interaction.editReply({ embeds: [embed] });
      }

      const usersData = await Promise.all(
        leaderboard.map(async (entry, i) => {
          const user = await interaction.client.users.fetch(entry.userId).catch(() => ({
            tag: interaction.t('commands.leaderboard.hidden_user'),
            displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png',
          }));

          return {
            top: i + 1,
            avatar: user.displayAvatarURL({ extension: 'png', size: 128 }),
            tag: user.tag || user.username || 'Unknown',
            score: entry.xp,
          };
        })
      );

      const [attachment, userRank] = await Promise.all([
        generateLeaderboardCard(usersData),
        XPService.getUserRank(interaction.guild.id, interaction.user.id),
      ]);

      await interaction.editReply({
        content: interaction.t('commands.leaderboard.success', { rank: ordinalize(userRank) }),
        files: [attachment]
      });
    } catch (error) {
      logger.error('leaderboard', 'Error in leaderboard command:', error);
      await interaction.editReply({ content: `${emojis.error} ${interaction.t('commands.leaderboard.error')}` });
    }
  }
};
