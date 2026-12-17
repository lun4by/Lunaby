const ChatService = require('../../services/ai/ChatService');
const AICore = require('../../services/ai/AICore');
const CooldownService = require('../../services/user/CooldownService');
const QuotaService = require('../../services/user/QuotaService');
const RoleService = require('../../services/user/RoleService');
const { sendStreamingMessage } = require('../../services/ai/StreamingService');
const { replaceOrReply } = require('../../utils/discord/replyUtils');
const ErrorHandler = require('../../utils/core/ErrorHandler');
const logger = require('../../utils/core/logger');
const { CHAT_COOLDOWN_SECONDS } = require('../../config/constants');

const CHAT_COOLDOWN_KEY = 'ai_chat';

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

async function handleChatRequest(message, content, { typingController = null, isCode = false } = {}) {
  const userId = message.author.id;

  if (CHAT_COOLDOWN_SECONDS > 0) {
    const role = await RoleService.getUserRole(userId);
    if (!RoleService.isPrivilegedRole(role)) {
      const cooldown = CooldownService.check(userId, CHAT_COOLDOWN_KEY, CHAT_COOLDOWN_SECONDS);
      if (cooldown.onCooldown) {
        typingController?.stop();
        const notice = message.t('system.chat_cooldown_wait', {
          remaining: cooldown.remaining,
          expiresAtUnix: cooldown.expiresAtUnix,
        });
        await message.reply(notice).catch(() => { });
        return;
      }
      CooldownService.set(userId, CHAT_COOLDOWN_KEY, CHAT_COOLDOWN_SECONDS);
    }
  }

  const quota = await QuotaService.canUseMessages(userId, 1);
  if (!quota.allowed) {
    typingController?.stop();
    await message.reply(message.t('system.quota_exceeded', { limit: quota.limit })).catch(() => { });
    return;
  }

  const language = message.t('system.lang_name');
  const displayName = resolveDisplayName(message);
  let messages = await ChatService.buildMessages({ userId, displayName, content, language, isCode });

  let reply;
  try {
    reply = await sendStreamingMessage(message.channel, messages, { typingController }, message);
  } catch (streamError) {
    ErrorHandler.logError('CHAT', 'Streaming failed, falling back to non-streaming', streamError, 'warn');

    try {
      if (AICore.isContextLengthError?.(streamError)) {
        logger.warn('chat', `Context length exceeded for ${userId}; retrying with 50% token budget`);
        messages = await ChatService.buildMessages({ userId, displayName, content, language, isCode, budgetScale: 0.5 });
      }
      reply = await ChatService.complete(messages);
      typingController?.pause();
      await replaceOrReply(message, streamError?.partialMessage, reply);
    } catch (fallbackError) {
      if (AICore.isContextLengthError?.(fallbackError)) {
        try {
          logger.warn('chat', `Context length exceeded on fallback for ${userId}; retrying once with 50% token budget`);
          const reducedMessages = await ChatService.buildMessages({ userId, displayName, content, language, isCode, budgetScale: 0.5 });
          reply = await ChatService.complete(reducedMessages);
          typingController?.pause();
          await replaceOrReply(message, streamError?.partialMessage, reply);
        } catch (retryError) {
          typingController?.stop();
          ErrorHandler.logError('CHAT', 'Context-reduced retry also failed', retryError);
          await message.reply(ErrorHandler.getUserFriendlyMessage(retryError, 'xử lý tin nhắn')).catch(() => {
            logger.error('chat', 'Failed to send error message to user');
          });
          return;
        }
      } else {
        typingController?.stop();
        ErrorHandler.logError('CHAT', 'Both streaming and fallback failed', fallbackError);
        await message.reply(ErrorHandler.getUserFriendlyMessage(fallbackError, 'xử lý tin nhắn')).catch(() => {
          logger.error('chat', 'Failed to send error message to user');
        });
        return;
      }
    } finally {
      typingController?.stop();
    }
  }

  await ChatService.saveExchange(userId, content, reply, {
    source: 'discord',
    guildId: message.guildId || message.guild?.id || null,
    channelId: message.channelId || message.channel?.id || null,
  });
  await QuotaService.recordMessageUsage(userId, 1);
}

module.exports = { handleChatRequest, resolveDisplayName };
