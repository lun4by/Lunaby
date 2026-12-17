const ConversationDB = require('../database/postgres/ConversationDB');
const MemoryService = require('./MemoryService');
const AICore = require('./AICore');
const prompts = require('../../config/prompts');
const Validators = require('../../utils/text/validators');
const SecurityUtils = require('../../utils/security/SecurityUtils');
const textUtils = require('../../utils/text/textUtils');
const logger = require('../../utils/core/logger');
const {
  REQUEST_TYPES,
  SUMMARY_MESSAGE_TRUNCATE_LENGTH,
  DETAILED_MEMORY_DISPLAY_COUNT,
  DEFAULT_MEMORY_DISPLAY_COUNT,
} = require('../../config/constants');
const {
  IMAGE_COMMAND_REGEX,
  IMAGE_NOT_ART_REGEX,
  MEMORY_COMMAND_REGEX,
  CODE_COMMAND_REGEX,
  MEMORY_ANALYSIS_SUMMARY_KEYWORDS,
  MEMORY_ANALYSIS_DETAILED_KEYWORDS,
} = require('../../config/patterns');

const MAX_CUSTOM_INSTRUCTIONS_LENGTH = 1500;
const MAX_DISPLAY_NAME_LENGTH = 64;

function sanitizeDisplayName(displayName) {
  if (typeof displayName !== 'string') return '';
  const singleLine = displayName.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_DISPLAY_NAME_LENGTH);
  if (!singleLine) return '';
  return SecurityUtils.validateMemoryContent(singleLine).isValid ? singleLine : '';
}

/**
 * Builds the request for one chat turn and stores the finished exchange.
 *
 * What is sent: one system message (persona, reply language, current user's
 * display name when available, custom instructions, remembered facts, response
 * guidance) + recent history + the user's message. What is stored: only the
 * user's text and the reply, so the guidance and memory block are not repeated
 * in every later request.
 */
class ChatService {
  detectRequestType(text) {
    const imageMatch = text.match(IMAGE_COMMAND_REGEX);
    // "vẽ biểu đồ doanh thu bằng python" is a code request, not a picture.
    if (imageMatch && !IMAGE_NOT_ART_REGEX.test(imageMatch[1])) return { type: REQUEST_TYPES.IMAGE, match: imageMatch };

    const memoryMatch = text.match(MEMORY_COMMAND_REGEX);
    if (memoryMatch) return { type: REQUEST_TYPES.MEMORY, match: memoryMatch };

    if (CODE_COMMAND_REGEX.test(text)) return { type: REQUEST_TYPES.CODE, match: null };
    return { type: REQUEST_TYPES.CHAT, match: null };
  }

  buildSystemPrompt({ language, memory, displayName, content, isCode, isNewConversation }) {
    const sections = [AICore.buildSystemPrompt(language)];

    const safeDisplayName = sanitizeDisplayName(displayName);
    if (safeDisplayName) {
      sections.push(`[Current user]\nDiscord display name: ${safeDisplayName}`);
    }

    const instructions = String(memory?.personalInfo?.customInstructions || '').trim();
    if (instructions) {
      sections.push(`[User's custom instructions]\n${instructions.slice(0, MAX_CUSTOM_INSTRUCTIONS_LENGTH)}`);
    }

    const memoryContext = MemoryService.buildMemoryContext(memory, content);
    if (memoryContext) sections.push(memoryContext);

    sections.push([
      '[Response guidance]',
      prompts.chat.instructions,
      prompts.chat.responseStyle,
      isNewConversation ? prompts.chat.newConversation : prompts.chat.ongoingConversation,
      prompts.chat.generalInstructions,
    ].join('\n'));

    if (isCode) sections.push(`${prompts.code.systemAddition.trim()}\n${prompts.code.suffix}`);
    return sections.join('\n\n');
  }

  /** Messages for the API: system prompt, cleaned recent history, then `content`. */
  async buildMessages({ userId, displayName = '', content, language, isCode = false }) {
    const [history, memory] = await Promise.all([
      ConversationDB.getHistory(userId),
      MemoryService.getUserMemory(userId),
    ]);

    const turns = Validators.cleanMessages([...history, { role: 'user', content }]);
    const system = this.buildSystemPrompt({
      language,
      memory,
      displayName,
      content,
      isCode,
      isNewConversation: turns.length <= 1,
    });

    return [{ role: 'system', content: system }, ...turns];
  }

  /** Non-streamed answer for the same messages (fallback when streaming fails). */
  async complete(messages) {
    const result = await AICore.processChatCompletion(messages);
    return result.content;
  }

  /**
   * Store the finished exchange, then update memory in the background.
   * Memory extraction is a second model call and must not delay the reply.
   */
  async saveExchange(userId, userContent, reply) {
    await ConversationDB.append(userId, [
      { role: 'user', content: userContent },
      { role: 'assistant', content: reply },
    ]);

    void MemoryService.recordInteraction(userId);
    void MemoryService.extractMemoryFromConversation(userId, userContent, reply).catch((error) => {
      logger.warn('chat_service', `Background memory update failed for ${userId}: ${error.message}`);
    });
  }

  async resetConversation(userId) {
    return ConversationDB.clear(userId);
  }

  async getMemoryAnalysis(userId, request = '') {
    const history = await ConversationDB.getHistory(userId);
    if (!history.length) {
      return 'Mình chưa có bất kỳ trí nhớ nào về cuộc trò chuyện của chúng ta. Hãy bắt đầu trò chuyện nào!';
    }

    const requestLower = request.toLowerCase();
    const formatMessage = (msg) => {
      const roleName = msg.role === 'user' ? 'Bạn' : 'Lunaby';
      const content = msg.content.length > SUMMARY_MESSAGE_TRUNCATE_LENGTH
        ? `${msg.content.slice(0, SUMMARY_MESSAGE_TRUNCATE_LENGTH)}...`
        : msg.content;
      return `${roleName}: ${content}`;
    };

    let analysis;
    if (MEMORY_ANALYSIS_SUMMARY_KEYWORDS.some((keyword) => requestLower.includes(keyword))) {
      analysis = '**Tóm tắt cuộc trò chuyện của chúng ta**\n\n'
        + `- Chúng ta đã trao đổi ${history.length} tin nhắn\n`
        + `- Cuộc trò chuyện bắt đầu cách đây ${textUtils.formatTimeAgo(history[0].timestamp || Date.now())}\n\n`
        + 'Đây là một số điểm chính từ cuộc trò chuyện:\n'
        + textUtils.extractKeyMessages(history).map((msg, index) => `${index + 1}. ${msg}`).join('\n');
    } else if (MEMORY_ANALYSIS_DETAILED_KEYWORDS.some((keyword) => requestLower.includes(keyword))) {
      const shown = history.slice(-DETAILED_MEMORY_DISPLAY_COUNT);
      const hidden = history.length - shown.length;
      analysis = (hidden > 0 ? `*[${hidden} tin nhắn trước đó không được hiển thị]*\n\n` : '')
        + '**Lịch sử đầy đủ cuộc trò chuyện của chúng ta**\n\n'
        + shown.map(formatMessage).join('\n\n');
    } else {
      analysis = '**Tóm tắt trí nhớ của cuộc trò chuyện**\n\n'
        + `- Chúng ta đã trao đổi ${history.length} tin nhắn\n`
        + `- Các chủ đề chính: ${textUtils.identifyMainTopics(history).join(', ')}\n\n`
        + '**Tin nhắn gần nhất:**\n'
        + history.slice(-DEFAULT_MEMORY_DISPLAY_COUNT).map(formatMessage).join('\n\n');
    }

    return analysis;
  }
}

module.exports = new ChatService();
