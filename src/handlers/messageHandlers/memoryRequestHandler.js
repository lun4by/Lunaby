const ChatService = require('../../services/ai/ChatService');
const { replyChunked } = require('../../utils/discord/replyUtils');
const logger = require('../../utils/core/logger');

async function handleMemoryRequest(message, request, typingController = null) {
  try {
    const analysis = await ChatService.getMemoryAnalysis(message.author.id, request);
    typingController?.pause();
    await replyChunked(message, analysis);
  } catch (error) {
    logger.error('memory', 'Error handling memory request:', error);
    await message.reply('Xin lỗi, mình gặp lỗi khi truy cập trí nhớ của cuộc trò chuyện.').catch(() => { });
  } finally {
    typingController?.stop();
  }
}

module.exports = { handleMemoryRequest };
