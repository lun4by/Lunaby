const logger = require('../../utils/core/logger');
const { DISCORD_MESSAGE_MAX_LENGTH } = require('../../config/constants');
const { splitMessageIntoChunks } = require('../../utils/text/string');

async function replyChunked(message, text) {
  if (text.length > DISCORD_MESSAGE_MAX_LENGTH) {
    const chunks = splitMessageIntoChunks(text, DISCORD_MESSAGE_MAX_LENGTH);
    for (const chunk of chunks) {
      await message.reply(chunk);
    }
  } else {
    await message.reply(text);
  }
}

async function handleMemoryRequest(message, ConversationService, memoryRequest, typingController = null) {
  try {
    const conversationId = ConversationService.extractUserId(message);
    const memoryAnalysis = await ConversationService.getMemoryAnalysis(conversationId, memoryRequest);

    typingController?.pause();
    await replyChunked(message, memoryAnalysis);
    typingController?.stop();
  } catch (error) {
    typingController?.stop();
    logger.error('memory', 'Error handling memory request:', error);
    await message.reply('Xin lỗi, mình gặp lỗi khi truy cập trí nhớ của cuộc trò chuyện.').catch(() => { });
  }
}

module.exports = { handleMemoryRequest, splitMessageIntoChunks, replyChunked };
