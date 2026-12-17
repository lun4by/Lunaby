const ChatService = require('../../services/ai/ChatService');
const QuotaService = require('../../services/user/QuotaService');
const { sendStreamingMessage } = require('../../services/ai/StreamingService');
const { replaceOrReply } = require('../../utils/discord/replyUtils');
const ErrorHandler = require('../../utils/core/ErrorHandler');
const logger = require('../../utils/core/logger');

/** Resolve the user's Discord display name for the current guild/message. */
function resolveDisplayName(message) {
  const userId = message?.author?.id;
  return (
    message?.member?.displayName
    || (userId ? message?.guild?.members?.cache?.get(userId)?.displayName : null)
    || message?.author?.displayName
    || message?.author?.globalName
    || message?.author?.username
    || ''
  );
}

/** Answer a chat or code request: stream the reply, fall back to one complete answer. */
async function handleChatRequest(message, content, { typingController = null, isCode = false } = {}) {
  const userId = message.author.id;

  const quota = await QuotaService.canUseMessages(userId, 1);
  if (!quota.allowed) {
    typingController?.stop();
    await message.reply(message.t('system.quota_exceeded', { limit: quota.limit })).catch(() => { });
    return;
  }

  const language = message.t('system.lang_name');
  const displayName = resolveDisplayName(message);
  const messages = await ChatService.buildMessages({ userId, displayName, content, language, isCode });

  let reply;
  try {
    reply = await sendStreamingMessage(message.channel, messages, { typingController }, message);
  } catch (streamError) {
    ErrorHandler.logError('CHAT', 'Streaming failed, falling back to non-streaming', streamError, 'warn');

    try {
      reply = await ChatService.complete(messages);
      typingController?.pause();
      await replaceOrReply(message, streamError?.partialMessage, reply);
    } catch (fallbackError) {
      typingController?.stop();
      ErrorHandler.logError('CHAT', 'Both streaming and fallback failed', fallbackError);
      await message.reply(ErrorHandler.getUserFriendlyMessage(fallbackError, 'xử lý tin nhắn')).catch(() => {
        logger.error('chat', 'Failed to send error message to user');
      });
      return;
    } finally {
      typingController?.stop();
    }
  }

  await ChatService.saveExchange(userId, content, reply);
  await QuotaService.recordMessageUsage(userId, 1);
}

module.exports = { handleChatRequest, resolveDisplayName };
