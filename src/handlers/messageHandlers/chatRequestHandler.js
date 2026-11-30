const logger = require('../../utils/core/logger');
const { sendStreamingMessage } = require('../../services/ai/StreamingService');
const { replyChunked } = require('./memoryRequestHandler');
const { DEFAULT_MODEL, DISCORD_MESSAGE_MAX_LENGTH } = require('../../config/constants');
const Validators = require('../../utils/text/validators');
const conversationManager = require('../conversationManager');
const prompts = require('../../config/prompts');
const ErrorHandler = require('../../utils/core/ErrorHandler');
const QuotaService = require('../../services/user/QuotaService');
const MemoryService = require('../../services/ai/MemoryService');

async function handleChatRequest(message, content, ConversationService, typingController = null) {
  const conversationId = ConversationService.extractUserId(message);
  const globalUserId = message.author.id;

  try {
    const quotaCheck = await QuotaService.canUseMessages(globalUserId, 1);
    if (!quotaCheck.allowed) {
      typingController?.stop();
      if (message.t) {
        return message.reply(message.t('system.quota_exceeded', { limit: quotaCheck.limit })).catch(() => { });
      }
      return message.reply(`Hết quyền sử dụng. Bạn đã đạt giới hạn ${quotaCheck.limit} lượt.`).catch(() => { });
    }

    const langKey = message.t ? message.t('system.lang_name') : 'Vietnamese';
    const systemPrompt = prompts.system.main.replace(/\$\{language\}/g, langKey);
    await conversationManager.loadConversationHistory(conversationId, systemPrompt, DEFAULT_MODEL);

    const memoryAwarePrompt = await ConversationService.enrichPromptWithMemory(content, conversationId);
    const enhancedPrompt = `${prompts.chat.instructions}\n${memoryAwarePrompt}`;

    await conversationManager.addMessage(conversationId, 'user', enhancedPrompt);
    const messages = conversationManager.getHistory(conversationId);

    logger.debug('chat', `Messages before validation: ${messages.length}`);
    const validMessages = Validators.cleanMessages(messages);
    logger.debug('chat', `Messages after validation: ${validMessages.length}`);

    if (validMessages.length === 0) {
      throw new Error('No valid messages after validation');
    }

    const replyTarget = message.guild ? message : null;
    const response = await sendStreamingMessage(
      message.channel,
      validMessages,
      { typingController },
      replyTarget
    );

    await conversationManager.addMessage(conversationId, 'assistant', response);
    await MemoryService.extractMemoryFromConversation(conversationId, content, response);
    await MemoryService.updateInteractionStats(conversationId);
    await QuotaService.recordMessageUsage(globalUserId, 1);
  } catch (streamError) {
    ErrorHandler.logError('CHAT', 'Streaming failed, falling back to non-streaming', streamError, 'warn');

    try {
      const response = await ConversationService.getCompletion(content, message);

      if (!response) {
        logger.error('chat', 'ConversationService returned null/undefined');
        const errStr = message.t ? message.t('system.error_occurred') : 'Xin lỗi, tôi không thể xử lý tin nhắn của bạn lúc này.';
        typingController?.stop();
        await message.reply(errStr).catch(() => { });
        return;
      }

      typingController?.pause();
      await replaceOrReply(message, streamError?.partialMessage, response);
      typingController?.stop();

      await QuotaService.recordMessageUsage(globalUserId, 1);
    } catch (fallbackError) {
      typingController?.stop();
      ErrorHandler.logError('CHAT', 'Both streaming and fallback failed', fallbackError);
      const userMessage = ErrorHandler.getUserFriendlyMessage(fallbackError, 'xử lý tin nhắn');
      await message.reply(userMessage).catch(() => {
        logger.error('chat', 'Failed to send error message to user');
      });
    }
  }
}

/**
 * Put the fallback answer into the half-streamed message when there is one,
 * so a failed stream does not leave a broken reply next to the real one.
 */
async function replaceOrReply(message, partialMessage, text) {
  if (partialMessage) {
    try {
      if (text.length <= DISCORD_MESSAGE_MAX_LENGTH) {
        await partialMessage.edit(text);
        return;
      }
      await partialMessage.delete();
    } catch {
      // message gone or not editable: fall back to a normal reply
    }
  }
  await replyChunked(message, text);
}

module.exports = { handleChatRequest, replaceOrReply };
