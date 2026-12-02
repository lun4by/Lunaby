const ChatService = require('../services/ai/ChatService');
const MaintenanceService = require('../services/system/MaintenanceService');
const { createTypingController } = require('../utils/discord/typingUtils');
const { handleMemoryRequest } = require('./messageHandlers/memoryRequestHandler');
const { handleChatRequest } = require('./messageHandlers/chatRequestHandler');
const { handleImageRequest } = require('./messageHandlers/imageRequestHandler');
const { ensureUserConsent } = require('./commands/commandGuards');
const { hasChannelPermission } = require('../utils/discord/permissionUtils');
const ErrorHandler = require('../utils/core/ErrorHandler');
const logger = require('../utils/core/logger');
const emojis = require('../config/emojis');
const { REQUEST_TYPES } = require('../config/constants');

const MENTION_REACTION = '👀';

/** Whether the message mentions the bot directly, via @here/@everyone, or via one of the bot's roles. */
function isBotMentioned(message, client) {
  const botId = client?.user?.id;
  if (!botId || !message?.mentions) return false;
  if (message.mentions.everyone) return true;
  if (message.mentions.users?.has?.(botId)) return true;

  const mentionedRoles = message.mentions.roles;
  const botRoles = message.guild?.members?.me?.roles?.cache;
  if (mentionedRoles?.size > 0 && botRoles) {
    for (const roleId of mentionedRoles.keys()) {
      if (botRoles.has(roleId)) return true;
    }
  }

  return false;
}

/** Auto-react with 👀 whenever the bot is mentioned (direct, @here, @everyone, or bot role). */
async function reactToBotMention(message, client) {
  if (message?.author?.bot || !message?.guild) return false;
  if (!isBotMentioned(message, client)) return false;
  if (await MaintenanceService.shouldBlockUser(message.author.id)) return false;

  const me = message.guild.members?.me;
  if (me && !hasChannelPermission(message.channel, me, 'AddReactions')) {
    return false;
  }

  try {
    await message.react(MENTION_REACTION);
    return true;
  } catch (error) {
    logger.debug('chat', `Failed to react to mention in channel ${message.channelId}: ${error.message}`);
    return false;
  }
}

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

  const maintenance = await MaintenanceService.shouldBlockUser(message.author.id);
  if (maintenance) {
    const notice = typeof message.t === 'function'
      ? MaintenanceService.formatMaintenanceNotice(message.t, maintenance)
      : (maintenance.reason
        ? `Bot hiện đang trong chế độ bảo trì.\n> **Lý do:** ${maintenance.reason}`
        : 'Bot hiện đang trong chế độ bảo trì. Vui lòng quay lại sau!');
    await message.reply(`${emojis.warning} ${notice}`).catch(() => { });
    return;
  }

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

module.exports = {
  MENTION_REACTION,
  handleMentionMessage,
  isBotMentioned,
  reactToBotMention,
};
