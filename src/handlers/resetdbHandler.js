const { MessageFlags } = require('discord.js');
const ConversationDB = require('../services/database/maria/ConversationDB');
const ProfileDB = require('../services/database/maria/ProfileDB');
const consentService = require('../services/user/consentService');
const emojis = require('../config/emojis.js');
const logger = require('../utils/core/logger.js');


async function handleResetdbInteraction(interaction) {
  if (!interaction.isButton()) return;

  const { customId, user } = interaction;
  const ownerId = process.env.OWNER_ID?.trim();

  if (user.id !== ownerId) {
    return interaction.reply({
      content: 'Bạn không có quyền thực hiện hành động này!',
      flags: MessageFlags.Ephemeral,
    });
  }

  try {
    if (customId === 'reset_database_confirm') {
      await interaction.update({
        content: '**Đang reset database...**',
        components: [],
      });

      const success = await ConversationDB.clearAll();

      if (success) {
        await interaction.editReply({
          content:
            '**Đã reset database thành công!**\n\n' +
            '> Tất cả dữ liệu đã được xóa\n' +
            '> Database đã được tạo lại\n' +
            '> Bot sẽ không còn nhớ cuộc trò chuyện trước đây\n\n' +
            '**Hệ thống đã sẵn sàng sử dụng!**',
        });
        logger.info('reset', `Owner ${user.tag} successfully reset database`);
      } else {
        await interaction.editReply({
          content:
            '**Lỗi khi reset database!**\n\n' +
            '> Có lỗi xảy ra trong quá trình reset\n' +
            '> Vui lòng kiểm tra logs để biết thêm chi tiết\n' +
            '> Liên hệ admin nếu vấn đề tiếp tục',
        });
        logger.error('reset', 'Database reset failed');
      }
    } else if (customId === 'reset_database_cancel') {
      await interaction.update({
        content:
          '**Đã hủy reset database!**\n\n' +
          '> Không có thay đổi nào được thực hiện\n' +
          '> Database vẫn giữ nguyên\n' +
          '> Tất cả dữ liệu được bảo toàn\n\n' +
          '**Hệ thống hoạt động bình thường!**',
        components: [],
      });

      logger.info('reset', `Owner ${user.tag} cancelled database reset`);
    } else if (customId === 'reset_users_confirm') {
      await interaction.update({
        content: `${emojis.lvoice.cooldown} **Đang reset user profiles...**`,
        components: [],
      });

      try {
        const mariaResult = await ProfileDB.resetAllUserData();
        if (!mariaResult.success) {
          throw new Error('Không thể reset dữ liệu user trong MariaDB');
        }
        consentService.clearCache();

        await interaction.editReply({
          content:
            '**Đã reset user profiles thành công!**\n\n' +
            `> User profiles MariaDB: ${mariaResult.deleted.user_profiles || 0}\n` +
            `> User levels MariaDB: ${mariaResult.deleted.user_levels || 0}\n` +
            `> User economy MariaDB: ${mariaResult.deleted.user_economy || 0}\n` +
            `> User consents MariaDB: ${mariaResult.deleted.user_consents || 0}\n` +
            '> Tất cả XP, level, achievements và consent đã bị xóa\n' +
            '> Users sẽ phải đồng ý consent lại\n' +
            '> Hệ thống đã sẵn sàng cho users mới\n\n' +
            '**User profiles đã được reset hoàn toàn!**',
        });

        logger.info('reset', `Reset user profile data: ${JSON.stringify(mariaResult.deleted)}`);
      } catch (error) {
        await interaction.editReply({
          content:
            '**Lỗi khi reset user profiles!**\n\n' +
            '> Có lỗi xảy ra trong quá trình reset\n' +
            '> Vui lòng kiểm tra logs để biết thêm chi tiết\n' +
            '> Liên hệ admin nếu vấn đề tiếp tục',
        });

        logger.error('reset', 'Error while resetting user profiles:', error);
      }
    } else if (customId === 'reset_users_cancel') {
      await interaction.update({
        content:
          '**Đã hủy reset user profiles!**\n\n' +
          '> Không có thay đổi nào được thực hiện\n' +
          '> User profiles vẫn giữ nguyên\n' +
          '> Tất cả dữ liệu users được bảo toàn\n\n' +
          '**Hệ thống hoạt động bình thường!**',
        components: [],
      });

      logger.info('reset', `Owner ${user.tag} cancelled user profiles reset`);
    }
  } catch (error) {
    logger.error('reset', `Error while processing reset interaction:`, error);
    const errPayload = { content: '**Có lỗi xảy ra khi xử lý yêu cầu. Vui lòng thử lại sau!**', flags: MessageFlags.Ephemeral };
    const respond = interaction.replied || interaction.deferred
      ? interaction.followUp(errPayload)
      : interaction.reply(errPayload);
    await respond.catch(() => { });
  }
}

module.exports = {
  handleResetdbInteraction,
};

