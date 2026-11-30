const ChatService = require('../services/ai/ChatService');
const { createTypingController } = require('../utils/discord/typingUtils');
const { handleMemoryRequest } = require('./messageHandlers/memoryRequestHandler');
const { handleChatRequest } = require('./messageHandlers/chatRequestHandler');
const { handleImageRequest } = require('./messageHandlers/imageRequestHandler');
const { ensureUserConsent } = require('./commands/commandGuards');
const ErrorHandler = require('../utils/core/ErrorHandler');
const logger = require('../utils/core/logger');
const emojis = require('../config/emojis');
const { REQUEST_TYPES } = require('../config/constants');

/** Replace user mentions with display names and drop the bot's own mention. */
function normalizeMentions(content, message, client) {
  return content
    .replace(/<@!?(\d+)>/g, (raw, userId) => {
      if (userId === client.user.id) return '';
      const user = message.mentions.users.get(userId);
      if (!user) return raw;
      return message.guild?.members.cache.get(userId)?.displayName || user.displayName || user.username;
    })
    .trim();
}

/** Messages that @mention the bot: route to image, memory or chat. */
async function handleMentionMessage(message, client) {
  if (message.author.bot || !message.guild) return;
  if (!message.mentions.users.has(client.user.id)) return;
  if (message.mentions.everyone || message.mentions.roles.size > 0) return;
  if (!(await ensureUserConsent(message, message.author))) return;

  const typingController = createTypingController(message.channel).start();

  try {
    const content = normalizeMentions(message.content, message, client);
    if (!content) {
      await message.reply('Tôi có thể giúp gì cho bạn hôm nay?');
      return;
    }

    const request = ChatService.detectRequestType(content);
    if (request.type === REQUEST_TYPES.IMAGE) {
      await handleImageRequest(message, request.match[1].trim(), typingController);
    } else if (request.type === REQUEST_TYPES.MEMORY) {
      await handleMemoryRequest(message, request.match[1]?.trim() || '', typingController);
    } else {
      await handleChatRequest(message, content, {
        typingController,
        isCode: request.type === REQUEST_TYPES.CODE,
      });
    }
  } catch (error) {
    logger.error('chat', `Error processing message from ${message.author.tag}:`, error);
    await message.reply(`${emojis.error} ${ErrorHandler.getUserFriendlyMessage(error, 'xử lý tin nhắn')}`).catch(() => { });
  } finally {
    typingController.stop();
  }
}

module.exports = { handleMentionMessage };
