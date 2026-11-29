const AICore = require('../../services/ai/AICore');
const logger = require('../../utils/core/logger');
const { sendStreamingMessage } = require('../../services/ai/StreamingService');
const { splitMessageIntoChunks } = require('./memoryRequestHandler');
const { DEFAULT_MODEL } = require('../../config/constants');
const Validators = require('../../utils/text/validators');
const conversationManager = require('../conversationManager');
const prompts = require('../../config/prompts');
const ErrorHandler = require('../../utils/core/ErrorHandler');
const QuotaService = require('../../services/user/QuotaService');
const MemoryService = require('../../services/ai/MemoryService');

function formatCodeResponse(text) {
  const { LANGUAGE_DETECTION_PATTERNS } = require('../../config/patterns');
  let language = 'javascript';

  for (const [lang, pattern] of Object.entries(LANGUAGE_DETECTION_PATTERNS)) {
    if (pattern.test(text)) {
      language = lang;
      break;
    }
  }

  return `\`\`\`${language}\n${text}\n\`\`\``;
}

async function handleCodeRequest(message, content, ConversationService, typingController = null) {
  try {
    const promptContent = content.replace(/<@!?\d+>/g, '').trim();
    const conversationId = ConversationService.extractUserId(message);
    const globalUserId = message.author.id;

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
    let messages = conversationManager.getHistory(conversationId);

    const isNewConversation = messages.length <= 2;
    const memoryAwarePrompt = await ConversationService.enrichPromptWithMemory(promptContent, conversationId);
    const enhancedPrompt = [
      prompts.chat.responseStyle,
      isNewConversation ? prompts.chat.newConversation : prompts.chat.ongoingConversation,
      prompts.chat.generalInstructions,
      `Code request: ${memoryAwarePrompt}`,
    ].join('\n');

    await conversationManager.addMessage(conversationId, 'user', enhancedPrompt);
    messages = conversationManager.getHistory(conversationId);

    const validMessages = Validators.cleanMessages(messages);

    if (validMessages.length === 0) {
      throw new Error('No valid messages for code request');
    }

    const response = await sendStreamingMessage(message.channel, validMessages, { typingController });
    await conversationManager.addMessage(conversationId, 'assistant', response);
    await MemoryService.extractMemoryFromConversation(conversationId, promptContent, response);
    await MemoryService.updateInteractionStats(conversationId);
    await QuotaService.recordMessageUsage(globalUserId, 1);

  } catch (streamError) {
    ErrorHandler.logError('CODE', 'Code streaming failed, falling back to non-streaming', streamError, 'warn');

    try {
      const result = await AICore.getCodeCompletion(content, { clientType: 'discord' });
      let formattedResponse = result.content || result;

      if (!formattedResponse.includes('```')) {
        formattedResponse = formatCodeResponse(formattedResponse);
      }

      typingController?.pause();
      if (formattedResponse.length > 2000) {
        const chunks = splitMessageIntoChunks(formattedResponse);
        for (const chunk of chunks) {
          await message.reply(chunk);
        }
      } else {
        await message.reply(formattedResponse);
      }
      typingController?.stop();

      await QuotaService.recordMessageUsage(globalUserId, 1);
    } catch (fallbackError) {
      typingController?.stop();
      ErrorHandler.logError('CODE', 'Both streaming and fallback failed', fallbackError);
      const userMessage = ErrorHandler.getUserFriendlyMessage(fallbackError, 'tạo mã');
      await message.reply(userMessage).catch(() => {
        logger.error('code', 'Failed to send error message to user');
      });
    }
  }
}

module.exports = { handleCodeRequest, formatCodeResponse };
