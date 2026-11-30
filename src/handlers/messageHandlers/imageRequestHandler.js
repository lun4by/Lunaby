const { AttachmentBuilder } = require('discord.js');
const AICore = require('../../services/ai/AICore');
const ConversationDB = require('../../services/database/mongo/ConversationDB');
const QuotaService = require('../../services/user/QuotaService');
const ErrorHandler = require('../../utils/core/ErrorHandler');
const emojis = require('../../config/emojis');

async function handleImageRequest(message, prompt, typingController = null) {
  const userId = message.author.id;

  try {
    const quota = await QuotaService.canUseImages(userId, 1);
    if (!quota.allowed) {
      await message.reply(message.t('system.quota_exceeded_image', { limit: quota.limit })).catch(() => { });
      return;
    }

    if (!prompt || prompt.length < 2) {
      await message.reply(`${emojis.error} Bạn muốn mình vẽ gì nào? Hãy diễn tả thật chi tiết chút coi!`);
      return;
    }

    const waitMsg = await message.reply(`${emojis.image.sparkle} Chờ xíu nhaa, Lunaby đang vẽ cho bạn nà...`);
    typingController?.refresh();

    // Content rules for images are enforced by LunabyAPI.
    const image = await AICore.generateImage(prompt);
    await waitMsg.edit({
      content: `${emojis.image.sparkle} Đây là tác phẩm Lunaby vẽ cho bạn nè`,
      files: [new AttachmentBuilder(image.buffer, { name: 'lunaby_art.png' })],
    });

    await ConversationDB.append(userId, [
      { role: 'user', content: `[Yêu cầu vẽ ảnh]: ${prompt}` },
      { role: 'assistant', content: `[Đã gửi 1 hình ảnh] Của bạn đây! Mình đã vẽ theo yêu cầu: "${prompt}"` },
    ]);
    await QuotaService.recordImageUsage(userId, 1);
  } catch (error) {
    ErrorHandler.logError('IMAGE', 'Image generation failed', error, 'warn');
    await message.reply(`${emojis.error} ${ErrorHandler.getUserFriendlyMessage(error, 'tạo ảnh')}`).catch(() => { });
  } finally {
    typingController?.stop();
  }
}

module.exports = { handleImageRequest };
