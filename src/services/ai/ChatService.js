const ConversationDB = require('../database/postgres/ConversationDB');
const MemoryService = require('./MemoryService');
const ContextService = require('./ContextService');
const CompactionService = require('./CompactionService');
const MemoryWorker = require('./MemoryWorker');
const AICore = require('./AICore');
const textUtils = require('../../utils/text/textUtils');
const logger = require('../../utils/core/logger');
const {
  REQUEST_TYPES,
  SUMMARY_MESSAGE_TRUNCATE_LENGTH,
  DETAILED_MEMORY_DISPLAY_COUNT,
  DEFAULT_MEMORY_DISPLAY_COUNT,
  MEMORY_EXTRACTION_BATCH_TURNS,
} = require('../../config/constants');
const {
  IMAGE_COMMAND_REGEX,
  IMAGE_NOT_ART_REGEX,
  MEMORY_COMMAND_REGEX,
  CODE_COMMAND_REGEX,
  MEMORY_ANALYSIS_SUMMARY_KEYWORDS,
  MEMORY_ANALYSIS_DETAILED_KEYWORDS,
} = require('../../config/patterns');

class ChatService {
  constructor() {
    this.pendingExtractionBuffers = new Map();
  }

  detectRequestType(text) {
    const imageMatch = text.match(IMAGE_COMMAND_REGEX);
    if (imageMatch && !IMAGE_NOT_ART_REGEX.test(imageMatch[1])) return { type: REQUEST_TYPES.IMAGE, match: imageMatch };

    const memoryMatch = text.match(MEMORY_COMMAND_REGEX);
    if (memoryMatch) return { type: REQUEST_TYPES.MEMORY, match: memoryMatch };

    if (CODE_COMMAND_REGEX.test(text)) return { type: REQUEST_TYPES.CODE, match: null };
    return { type: REQUEST_TYPES.CHAT, match: null };
  }

  buildSystemPrompt({ language, memory, displayName, content, isCode, isNewConversation }) {
    const instructions = String(memory?.personalInfo?.customInstructions || '').trim().slice(0, 1500);
    const memoryContext = MemoryService.buildMemoryContext(memory, content);
    return ContextService.buildCoreSystemSections({
      language,
      displayName,
      instructions,
      memoryContext,
      summaryContext: '',
      retrievedContext: '',
      isCode,
      isNewConversation,
    });
  }

  async buildContext({ userId, chatId = null, displayName = '', content, language, isCode = false, budgetScale = 1 }) {
    return ContextService.build({ userId, chatId, displayName, content, language, isCode, budgetScale });
  }

  async buildMessages({ userId, chatId = null, displayName = '', content, language, isCode = false, budgetScale = 1 }) {
    const context = await this.buildContext({ userId, chatId, displayName, content, language, isCode, budgetScale });
    return context.messages;
  }

  async complete(messages) {
    const result = await AICore.processChatCompletion(messages);
    return result.content;
  }

  /**
   * Lưu lượt chat vào `messages` và đẩy job vào outbox `memory_jobs` trong cùng transaction
   * (trích xuất ngay khi user yêu cầu nhớ rõ ràng, hoặc gom lô theo batch).
   */
  async saveExchange(userId, userContent, reply, meta = {}) {
    const enqueueJobs = [];
    const skipExtract = MemoryService.shouldSkipExtraction(userContent, reply);
    const explicit = MemoryService.isExplicitRememberRequest(userContent);

    if (!skipExtract) {
      if (explicit) {
        enqueueJobs.push({
          type: 'extract_memory',
          payload: {
            explicit: true,
            exchanges: [{ userMessage: userContent, aiResponse: reply }],
          },
        });
      } else {
        const buffer = this.pendingExtractionBuffers.get(userId) || [];
        buffer.push({ userMessage: userContent, aiResponse: reply });
        if (buffer.length >= MEMORY_EXTRACTION_BATCH_TURNS) {
          this.pendingExtractionBuffers.delete(userId);
          enqueueJobs.push({
            type: 'extract_memory',
            payload: {
              explicit: false,
              exchanges: buffer,
            },
          });
        } else {
          this.pendingExtractionBuffers.set(userId, buffer);
        }
      }
    }

    const appendRes = await ConversationDB.appendMessages(
      userId,
      [
        { role: 'user', content: userContent },
        { role: 'assistant', content: reply },
      ],
      {
        chatId: meta.chatId || null,
        source: meta.source || 'discord',
        guildId: meta.guildId || null,
        channelId: meta.channelId || null,
        enqueueJobs,
      }
    );

    void MemoryService.recordInteraction(userId);

    if (appendRes?.ok && appendRes.chat?.id) {
      void (async () => {
        try {
          const unsummarized = await ConversationDB.getUnsummarizedMessages(
            appendRes.chat.id,
            appendRes.chat.summaryUntilMessageId
          );
          if (CompactionService.shouldCompact(unsummarized)) {
            const flushedBuffer = this.pendingExtractionBuffers.get(userId);
            if (flushedBuffer?.length) {
              this.pendingExtractionBuffers.delete(userId);
              await require('../database/postgres/MemoryDB').enqueueJob({
                userId,
                chatId: appendRes.chat.id,
                type: 'extract_memory',
                payload: { explicit: false, exchanges: flushedBuffer },
              });
            }
            await require('../database/postgres/MemoryDB').enqueueJob({
              userId,
              chatId: appendRes.chat.id,
              type: 'compact_chat',
              payload: { force: false },
              dedupeQueued: true,
            });
          }
          await MemoryWorker.drainOnce(3);
        } catch (error) {
          logger.warn('chat_service', `Background outbox dispatch failed for ${userId}: ${error.message}`);
        }
      })();
    }

    return appendRes;
  }

  async resetConversation(userId, { chatId = null } = {}) {
    this.pendingExtractionBuffers.delete(userId);
    return ConversationDB.clear(userId, { chatId });
  }

  async getMemoryAnalysis(userId, request = '') {
    const [stats, history, items] = await Promise.all([
      ConversationDB.getHistoryStats(userId),
      ConversationDB.getRecentMessages(userId, { limit: 30 }),
      MemoryService.listUserMemoryItems(userId, { statuses: ['active'] }).catch(() => []),
    ]);

    if (!history.length && !items.length && !stats.chat?.summary) {
      return 'Mình chưa có bất kỳ trí nhớ nào về cuộc trò chuyện của chúng ta. Hãy bắt đầu trò chuyện nào!';
    }

    const requestLower = request.toLowerCase();
    const totalCount = Math.max(stats.count || 0, history.length);
    const startTs = stats.firstTimestamp || history[0]?.timestamp || Date.now();

    const formatMessage = (msg) => {
      const roleName = msg.role === 'user' ? 'Bạn' : 'Lunaby';
      const content = msg.content.length > SUMMARY_MESSAGE_TRUNCATE_LENGTH
        ? `${msg.content.slice(0, SUMMARY_MESSAGE_TRUNCATE_LENGTH)}...`
        : msg.content;
      return `${roleName}: ${content}`;
    };

    const summaryBlock = CompactionService.formatSummaryForPrompt(stats.chat?.summary, 500);

    if (MEMORY_ANALYSIS_SUMMARY_KEYWORDS.some((keyword) => requestLower.includes(keyword))) {
      return '**Tóm tắt cuộc trò chuyện của chúng ta**\n\n'
        + `- Tổng số tin nhắn đã lưu: ${totalCount} (bộ nhớ dài hạn: ${items.length} mục)\n`
        + `- Cuộc trò chuyện bắt đầu cách đây ${textUtils.formatTimeAgo(startTs)}\n\n`
        + (summaryBlock ? `${summaryBlock}\n\n` : '')
        + 'Đây là một số điểm chính từ cuộc trò chuyện gần đây:\n'
        + textUtils.extractKeyMessages(history).map((msg, index) => `${index + 1}. ${msg}`).join('\n');
    }

    if (MEMORY_ANALYSIS_DETAILED_KEYWORDS.some((keyword) => requestLower.includes(keyword))) {
      const shown = history.slice(-DETAILED_MEMORY_DISPLAY_COUNT);
      const hidden = Math.max(0, totalCount - shown.length);
      return (hidden > 0 ? `*[${hidden} tin nhắn trước đó không được hiển thị]*\n\n` : '')
        + (summaryBlock ? `${summaryBlock}\n\n` : '')
        + '**Lịch sử gần đây của cuộc trò chuyện**\n\n'
        + shown.map(formatMessage).join('\n\n');
    }

    return '**Tóm tắt trí nhớ của cuộc trò chuyện**\n\n'
      + `- Tổng số tin nhắn đã lưu: ${totalCount} | Mục nhớ dài hạn: ${items.length}\n`
      + `- Các chủ đề gần đây: ${textUtils.identifyMainTopics(history).join(', ')}\n\n`
      + (summaryBlock ? `${summaryBlock}\n\n` : '')
      + '**Tin nhắn gần nhất:**\n'
      + history.slice(-DEFAULT_MEMORY_DISPLAY_COUNT).map(formatMessage).join('\n\n');
  }
}

module.exports = new ChatService();
