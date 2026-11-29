const { AttachmentBuilder } = require("discord.js");
const logger = require("../../utils/core/logger");
const ImageService = require("../../services/ai/ImageService");
const QuotaService = require("../../services/user/QuotaService");
const ErrorHandler = require("../../utils/core/ErrorHandler");
const conversationManager = require("../conversationManager");
const emojis = require("../../config/emojis");

async function handleImageRequest(message, content, requestMatch, typingController = null) {
  try {
    const conversationId = message.author.id;
    const globalUserId = message.author.id;

    const quotaCheck = await QuotaService.canUseImages(globalUserId, 1);
    if (!quotaCheck.allowed) {
      typingController?.stop();
      if (message.t) {
        return message.reply(message.t('system.quota_exceeded_image', { limit: quotaCheck.limit })).catch(() => { });
      }
      return message.reply(`Hết quyền sử dụng. Bạn đã đạt giới hạn ${quotaCheck.limit} lượt Lunaby Vision.`).catch(() => { });
    }

    const userPrompt = requestMatch && requestMatch[1] ? requestMatch[1].trim() : content;

    if (!userPrompt || userPrompt.length < 2) {
      typingController?.stop();
      return message.reply(`${emojis.error} Bạn muốn mình vẽ gì nào? Hãy diễn tả thật chi tiết chút coi!`);
    }

    const waitMsg = await message.reply(`${emojis.image.sparkle} Chờ xíu nhaa, Lunaby đang vẽ cho bạn nà...`);
    typingController?.refresh();

    const imageResult = await ImageService.generateImage(userPrompt);
    const attachment = new AttachmentBuilder(imageResult.buffer, { name: "lunaby_art.png" });

    await waitMsg.edit({ content: `${emojis.image.sparkle} Đây là tác phẩm Lunaby vẽ cho bạn nè`, files: [attachment] });
    typingController?.stop();

    await conversationManager.addMessage(conversationId, "user", `[Yêu cầu vẽ ảnh]: ${userPrompt}`);
    await conversationManager.addMessage(conversationId, "assistant", `[Đã gửi 1 hình ảnh] Của bạn đây! Mình đã vẽ theo yêu cầu: "${userPrompt}"`);

    await QuotaService.recordImageUsage(globalUserId, 1);
  } catch (error) {
    logger.error("image", "Error processing image generation:", error);
    ErrorHandler.logError("IMAGE", "Image Generation failed", error, "warn");

    const errorText = ErrorHandler.getUserFriendlyMessage(error, "tạo ảnh");
    await message.reply(`${emojis.error} ${errorText}`).catch(() => { });
    typingController?.stop();
  }
}

module.exports = { handleImageRequest };
