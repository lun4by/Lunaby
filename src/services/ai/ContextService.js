const ConversationDB = require('../database/postgres/ConversationDB');
const MemoryService = require('./MemoryService');
const CompactionService = require('./CompactionService');
const AICore = require('./AICore');
const TokenBudget = require('./TokenBudget');
const prompts = require('../../config/prompts');
const Validators = require('../../utils/text/validators');
const SecurityUtils = require('../../utils/security/SecurityUtils');
const { scoreTextMatch } = require('../../utils/text/vietnamese');
const {
  RECENT_HISTORY_FETCH_LIMIT,
} = require('../../config/constants');

const MAX_CUSTOM_INSTRUCTIONS_LENGTH = 1500;
const MAX_DISPLAY_NAME_LENGTH = 64;

function sanitizeDisplayName(displayName) {
  if (typeof displayName !== 'string') return '';
  const singleLine = displayName.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_DISPLAY_NAME_LENGTH);
  if (!singleLine) return '';
  return SecurityUtils.validateMemoryContent(singleLine).isValid ? singleLine : '';
}

/**
 * Dựng context gửi cho `AICore` theo ngân sách token, ưu tiên giữ system prompt,
 * memory/summary, trích đoạn lịch sử cũ liên quan và các tin nhắn gần nhất.
 */
class ContextService {
  buildCoreSystemSections({ language, displayName, instructions, memoryContext, summaryContext, retrievedContext, isCode, isNewConversation }) {
    const sections = [AICore.buildSystemPrompt(language)];

    const safeDisplayName = sanitizeDisplayName(displayName);
    if (safeDisplayName) {
      sections.push(`[Current user]\nDiscord display name: ${safeDisplayName}`);
    }

    if (instructions) {
      sections.push(`[User's custom instructions]\n${instructions}`);
    }

    if (memoryContext) sections.push(memoryContext);
    if (summaryContext) sections.push(summaryContext);
    if (retrievedContext) sections.push(retrievedContext);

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

  async searchOlderExcerpts(chat, query, { oldestRecentId = null, tokenBudget = 0, allowHistorySearch = true } = {}) {
    if (!allowHistorySearch || !chat?.id || !oldestRecentId || tokenBudget < 60) return '';
    const querySnippet = String(query || '').trim().slice(0, 400);
    if (querySnippet.length < 12) return '';

    const olderMessages = await ConversationDB.getOlderMessages(chat.id, { beforeId: oldestRecentId, limit: 150 });
    if (!olderMessages.length) return '';

    const scored = olderMessages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => {
        const { bm25, phrase } = scoreTextMatch(querySnippet, String(m.content || '').slice(0, 1200));
        const relevance = 0.6 * phrase + 0.4 * bm25;
        return { ...m, relevance };
      })
      .filter((m) => m.relevance >= 0.35)
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, 4);

    if (!scored.length) return '';

    const lines = [];
    let used = TokenBudget.estimateTokens('[Relevant earlier excerpts]');
    for (const msg of scored) {
      const dateStr = new Date(msg.timestamp || Date.now()).toISOString().slice(0, 10);
      const roleLabel = msg.role === 'user' ? 'User' : 'Lunaby';
      const clipped = TokenBudget.truncateToTokenLimit(msg.content, Math.min(220, tokenBudget - used));
      const line = `- (${dateStr}, ${roleLabel}): ${clipped}`;
      const tokens = TokenBudget.estimateTokens(line);
      if (used + tokens > tokenBudget) break;
      lines.push(line);
      used += tokens;
    }

    return lines.length ? `[Relevant earlier excerpts]\n${lines.join('\n')}` : '';
  }

  /** Đóng gói các lượt gần nhất từ mới tới cũ trong `tokenLimit` rồi đảo lại đúng thứ tự thời gian. */
  packRecentTurns(cleanedHistory = [], tokenLimit = 4096) {
    if (!cleanedHistory.length || tokenLimit <= 0) return [];

    const packedReversed = [];
    let used = 0;

    for (let i = cleanedHistory.length - 1; i >= 0; i--) {
      const turn = cleanedHistory[i];
      const turnTokens = TokenBudget.estimateMessageTokens(turn);
      if (used + turnTokens > tokenLimit) break;
      packedReversed.push(turn);
      used += turnTokens;
    }

    const chronological = packedReversed.reverse();
    while (chronological.length > 0 && chronological[0].role !== 'user') {
      chronological.shift();
    }
    return chronological;
  }

  async build({
    userId,
    chatId = null,
    displayName = '',
    content,
    language = 'Vietnamese',
    isCode = false,
    hasTools = true,
    budgetScale = 1,
  }) {
    const budget = TokenBudget.computeBudget({ scale: budgetScale, hasTools });
    const chat = await ConversationDB.resolveChat(userId, chatId);
    const resolvedChatId = chat?.id || null;

    const [history, memory] = await Promise.all([
      ConversationDB.getRecentMessages(userId, { chatId: resolvedChatId, limit: RECENT_HISTORY_FETCH_LIMIT }),
      MemoryService.getUserMemory(userId, {
        scopeType: chat?.scopeType,
        scopeId: chat?.scopeId,
      }),
    ]);

    const rawInstructions = String(memory?.personalInfo?.customInstructions || '').trim().slice(0, MAX_CUSTOM_INSTRUCTIONS_LENGTH);
    const instructions = TokenBudget.truncateToTokenLimit(rawInstructions, budget.instructions);

    let memoryContext = MemoryService.buildMemoryContext(memory, content, { tokenBudget: budget.memory });
    let summaryContext = CompactionService.formatSummaryForPrompt(chat?.summary, budget.summary);

    const cleanedHistory = Validators.cleanMessages(history);

    // Phần budget dư từ system/memory/summary được dồn sang cho tin nhắn gần nhất.
    const staticUsed = TokenBudget.estimateTokens(AICore.buildSystemPrompt(language))
      + TokenBudget.estimateTokens(instructions)
      + TokenBudget.estimateTokens(memoryContext)
      + TokenBudget.estimateTokens(summaryContext)
      + 400;
    const currentUserTokens = TokenBudget.estimateMessageTokens({ role: 'user', content });
    const slackForRecent = Math.max(
      budget.recentMessages,
      budget.inputBudget - staticUsed - budget.retrievedHistory - currentUserTokens
    );

    let packedHistory = this.packRecentTurns(cleanedHistory, slackForRecent);

    const oldestHistoryId = history.length > packedHistory.length && history[0]?.id
      ? history[Math.max(0, history.length - packedHistory.length)]?.id
      : null;
    let retrievedContext = await this.searchOlderExcerpts(chat, content, {
      oldestRecentId: oldestHistoryId,
      tokenBudget: budget.retrievedHistory,
      allowHistorySearch: memory?.privacy?.allowSearchHistoryReference !== false,
    });

    const isNewConversation = packedHistory.length === 0;
    let safeContent = content;

    const assemble = () => {
      const system = this.buildCoreSystemSections({
        language,
        displayName,
        instructions,
        memoryContext,
        summaryContext,
        retrievedContext,
        isCode,
        isNewConversation,
      });
      return [{ role: 'system', content: system }, ...packedHistory, { role: 'user', content: safeContent }];
    };

    let messages = assemble();

    // Cắt giảm theo thứ tự ưu tiên nếu tổng token vẫn vượt budget.inputBudget.
    if (TokenBudget.estimateMessagesTokens(messages) > budget.inputBudget) {
      retrievedContext = '';
      messages = assemble();
    }
    if (TokenBudget.estimateMessagesTokens(messages) > budget.inputBudget && memoryContext) {
      memoryContext = TokenBudget.truncateToTokenLimit(memoryContext, Math.floor(budget.memory * 0.5));
      messages = assemble();
    }
    if (TokenBudget.estimateMessagesTokens(messages) > budget.inputBudget && summaryContext) {
      summaryContext = CompactionService.formatSummaryForPrompt(chat?.summary, Math.floor(budget.summary * 0.4));
      messages = assemble();
    }
    while (packedHistory.length > 0 && TokenBudget.estimateMessagesTokens(messages) > budget.inputBudget) {
      packedHistory.shift();
      while (packedHistory.length > 0 && packedHistory[0].role !== 'user') packedHistory.shift();
      messages = assemble();
    }
    if (TokenBudget.estimateMessagesTokens(messages) > budget.inputBudget) {
      memoryContext = '';
      summaryContext = '';
      messages = assemble();
    }
    if (TokenBudget.estimateMessagesTokens(messages) > budget.inputBudget) {
      const systemTokens = TokenBudget.estimateMessageTokens(messages[0]) + 128;
      const maxUserTokens = Math.max(256, budget.inputBudget - systemTokens);
      safeContent = TokenBudget.truncateToTokenLimit(safeContent, maxUserTokens);
      messages = assemble();
    }

    const estimatedPromptTokens = TokenBudget.estimateMessagesTokens(messages);

    return {
      messages,
      chat,
      memory,
      budget,
      estimatedPromptTokens,
      isNewConversation,
    };
  }
}

module.exports = new ContextService();
module.exports.sanitizeDisplayName = sanitizeDisplayName;
