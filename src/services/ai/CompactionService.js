const ConversationDB = require('../database/postgres/ConversationDB');
const MemoryService = require('./MemoryService');
const AICore = require('./AICore');
const TokenBudget = require('./TokenBudget');
const prompts = require('../../config/prompts');
const logger = require('../../utils/core/logger');
const {
  COMPACTION_TRIGGER_RATIO,
  COMPACTION_TRIGGER_MESSAGES,
  COMPACTION_KEEP_RECENT_MESSAGES,
  COMPACTION_LEVEL2_THRESHOLD,
  COMPACTION_MAX_TOKENS,
  CONTEXT_BUDGET_RATIOS,
} = require('../../config/constants');

function parseStructuredSummary(raw) {
  if (!raw) {
    return {
      summary: '',
      decisions: [],
      open_tasks: [],
      facts: [],
      entities: [],
      unresolved_questions: [],
    };
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return {
      summary: String(raw.summary || '').trim(),
      decisions: Array.isArray(raw.decisions) ? raw.decisions.map(String) : [],
      open_tasks: Array.isArray(raw.open_tasks) ? raw.open_tasks.map(String) : [],
      facts: Array.isArray(raw.facts) ? raw.facts.map(String) : [],
      entities: Array.isArray(raw.entities) ? raw.entities.map(String) : [],
      unresolved_questions: Array.isArray(raw.unresolved_questions) ? raw.unresolved_questions.map(String) : [],
    };
  }
  const text = String(raw).trim();
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parseStructuredSummary(parsed);
      }
    } catch {
      // Fallback sang tóm tắt dạng plain text
    }
  }
  return {
    summary: text,
    decisions: [],
    open_tasks: [],
    facts: [],
    entities: [],
    unresolved_questions: [],
  };
}

function mergeUniqueStrings(prev = [], next = [], cap = 15) {
  const seen = new Set();
  const out = [];
  for (const item of [...prev, ...next]) {
    const clean = String(item || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out.slice(-cap);
}

/**
 * Service compaction tóm tắt lăn có cấu trúc (`conversation_summaries` + `chats.summary`).
 * Dùng lock theo chatId và PostgreSQL advisory lock để tránh chạy trùng và giữ nguyên tin nhắn gốc.
 */
class CompactionService {
  constructor() {
    this.inFlightChats = new Map();
  }

  shouldCompact(unsummarizedMessages = [], historyBudgetTokens = null) {
    if (!Array.isArray(unsummarizedMessages) || unsummarizedMessages.length <= COMPACTION_KEEP_RECENT_MESSAGES) {
      return false;
    }

    if (unsummarizedMessages.length >= COMPACTION_TRIGGER_MESSAGES) {
      return true;
    }

    const budget = historyBudgetTokens
      || Math.floor(TokenBudget.computeBudget().inputBudget * CONTEXT_BUDGET_RATIOS.recentMessages);
    const totalTokens = unsummarizedMessages.reduce(
      (sum, msg) => sum + (msg.tokenCount || TokenBudget.estimateTokens(msg.content)),
      0
    );
    return totalTokens >= Math.floor(budget * COMPACTION_TRIGGER_RATIO);
  }

  /** Format summary trong `maxTokens`, ưu tiên giữ decisions và open_tasks khi thiếu budget. */
  formatSummaryForPrompt(rawSummary, maxTokens = 1500) {
    if (!rawSummary || maxTokens <= 20) return '';
    const parsed = parseStructuredSummary(rawSummary);
    const blocks = [];

    if (parsed.decisions.length) blocks.push(`Decisions:\n${parsed.decisions.map((d) => `- ${d}`).join('\n')}`);
    if (parsed.open_tasks.length) blocks.push(`Open tasks:\n${parsed.open_tasks.map((t) => `- ${t}`).join('\n')}`);
    if (parsed.entities.length) blocks.push(`Entities: ${parsed.entities.join(', ')}`);
    if (parsed.unresolved_questions.length) {
      blocks.push(`Unresolved: ${parsed.unresolved_questions.join('; ')}`);
    }
    if (parsed.summary) blocks.push(`Summary: ${parsed.summary}`);

    if (!blocks.length) return '';
    const header = '[Conversation summary]';
    const full = `${header}\n${blocks.join('\n')}`;
    if (TokenBudget.estimateTokens(full) <= maxTokens) return full;

    const priorityBlocks = blocks.filter((b) => !b.startsWith('Summary:'));
    const priorityText = [header, ...priorityBlocks].join('\n');
    const remainingTokens = maxTokens - TokenBudget.estimateTokens(priorityText) - 8;
    if (remainingTokens > 40 && parsed.summary) {
      const clipped = TokenBudget.truncateToTokenLimit(`Summary: ${parsed.summary}`, remainingTokens);
      return `${priorityText}\n${clipped}`;
    }
    return TokenBudget.truncateToTokenLimit(priorityText, maxTokens);
  }

  async summarizeMessages(messages, previousSummary = '') {
    const transcript = messages
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${String(m.content || '').slice(0, 1800)}`)
      .join('\n');

    try {
      const prompt = AICore.renderTemplate(prompts.compaction.summarize, {
        previousSummary: previousSummary || 'None',
        transcript,
      });

      const result = await AICore.processChatCompletion([
        { role: 'system', content: 'You compress conversation history into structured JSON only.' },
        { role: 'user', content: prompt },
      ], {
        max_tokens: COMPACTION_MAX_TOKENS,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        tool_choice: 'none',
      });

      const parsed = parseStructuredSummary(result.content);
      if (parsed.summary || parsed.decisions.length || parsed.open_tasks.length) {
        return parsed;
      }
    } catch (error) {
      logger.warn('compaction', `LLM compaction failed, using fallback summary: ${error.message}`);
    }

    const snippets = messages.slice(-6).map((m) => `${m.role}: ${String(m.content || '').slice(0, 120)}`);
    return {
      summary: snippets.join(' | ').slice(0, 800),
      decisions: [],
      open_tasks: [],
      facts: [],
      entities: [],
      unresolved_questions: [],
    };
  }

  async compactChat(chatId, {
    force = false,
    keepRecent = COMPACTION_KEEP_RECENT_MESSAGES,
    historyBudgetTokens = null,
  } = {}) {
    if (!chatId) return { compacted: false, reason: 'missing_chat_id' };

    if (this.inFlightChats.has(chatId)) {
      return this.inFlightChats.get(chatId);
    }

    const run = this.compactChatInternal(chatId, { force, keepRecent, historyBudgetTokens })
      .finally(() => {
        if (this.inFlightChats.get(chatId) === run) {
          this.inFlightChats.delete(chatId);
        }
      });
    this.inFlightChats.set(chatId, run);
    return run;
  }

  async compactChatInternal(chatId, { force, keepRecent, historyBudgetTokens }) {
    const chat = await ConversationDB.getChatById(chatId);
    if (!chat) return { compacted: false, reason: 'chat_not_found' };

    const unsummarized = await ConversationDB.getUnsummarizedMessages(chatId, chat.summaryUntilMessageId);
    if (!force && !this.shouldCompact(unsummarized, historyBudgetTokens)) {
      return { compacted: false, reason: 'below_threshold' };
    }
    if (unsummarized.length <= Math.max(2, keepRecent)) {
      return { compacted: false, reason: 'nothing_to_compact' };
    }

    const toCompact = unsummarized.slice(0, unsummarized.length - keepRecent);
    if (!toCompact.length) return { compacted: false, reason: 'nothing_to_compact' };

    // Gọi model tóm tắt ngoài transaction để không giữ DB lock trong lúc chờ HTTP.
    const nextSummary = await this.summarizeMessages(toCompact, chat.summary || '');

    const result = await ConversationDB.withCompactionLock(chatId, async (conn) => {
      // Đọc lại summary_until_message_id dưới advisory lock phòng trường hợp worker khác vừa chạy xong.
      const [freshChat] = await conn.query('SELECT summary, summary_until_message_id FROM chats WHERE id = ? LIMIT 1', [chatId]);
      const currentUntil = Number(freshChat?.summary_until_message_id || 0);
      const targetLastId = toCompact[toCompact.length - 1].id;
      if (targetLastId <= currentUntil) {
        return { compacted: false, reason: 'already_compacted', chat: freshChat };
      }

      const prev = parseStructuredSummary(freshChat?.summary);
      const mergedRolling = {
        summary: nextSummary.summary || prev.summary,
        decisions: nextSummary.decisions.length ? nextSummary.decisions : prev.decisions,
        open_tasks: nextSummary.open_tasks.length ? nextSummary.open_tasks : prev.open_tasks,
        facts: mergeUniqueStrings(prev.facts, nextSummary.facts, 20),
        entities: mergeUniqueStrings(prev.entities, nextSummary.entities, 25),
        unresolved_questions: nextSummary.unresolved_questions,
      };
      const rollingJson = JSON.stringify(mergedRolling);

      const summaryId = await ConversationDB.saveCompactionResult(conn, {
        chatId,
        fromMessageId: toCompact[0].id,
        toMessageId: targetLastId,
        level: 1,
        summary: nextSummary.summary,
        decisions: nextSummary.decisions,
        openTasks: nextSummary.open_tasks,
        entities: nextSummary.entities,
        facts: nextSummary.facts,
        unresolvedQuestions: nextSummary.unresolved_questions,
        rollingSummary: rollingJson,
        tokenCount: TokenBudget.estimateTokens(rollingJson),
        model: 'lunaby',
      });

      return {
        compacted: true,
        summaryId,
        fromMessageId: toCompact[0].id,
        toMessageId: targetLastId,
        summarizedCount: toCompact.length,
        mergedRolling,
      };
    });

    if (!result.compacted) return result;

    await this.maybeCompactLevel2(chatId).catch((error) => {
      logger.warn('compaction', `Level-2 rollup skipped for ${chatId}: ${error.message}`);
    });

    // Đẩy facts, decisions và open_tasks vào long-term memory kèm nguồn chatId/messageId.
    const candidates = [
      ...nextSummary.facts.map((fact) => ({ type: 'fact', content: fact, importance: 6, confidence: 0.8 })),
      ...nextSummary.decisions.map((decision) => ({ type: 'decision', content: decision, importance: 7, confidence: 0.85 })),
      ...nextSummary.open_tasks.map((task) => ({ type: 'commitment', content: task, importance: 7, confidence: 0.8 })),
    ];
    if (candidates.length) {
      await MemoryService.commitCandidates(chat.userId, candidates, {
        scopeType: chat.scopeType,
        scopeId: chat.scopeId,
        chatId: chat.id,
        messageId: toCompact[toCompact.length - 1].id,
      }).catch((error) => {
        logger.warn('compaction', `Promoting compacted facts failed for ${chat.userId}: ${error.message}`);
      });
    }

    return result;
  }

  async maybeCompactLevel2(chatId) {
    const level1 = await ConversationDB.getSummaries(chatId, { level: 1, limit: COMPACTION_LEVEL2_THRESHOLD + 2 });
    if (level1.length < COMPACTION_LEVEL2_THRESHOLD) return false;

    const level2 = await ConversationDB.getSummaries(chatId, { level: 2, limit: 1 });
    const lastL2End = level2.length ? level2[level2.length - 1].toMessageId : 0;
    const uncovered = level1.filter((s) => s.toMessageId > lastL2End);
    if (uncovered.length < COMPACTION_LEVEL2_THRESHOLD) return false;

    const syntheticTurns = uncovered.map((s) => ({
      role: 'assistant',
      content: `${s.summary} Decisions: ${s.decisions.join('; ')} Tasks: ${s.openTasks.join('; ')}`,
    }));
    const rolled = await this.summarizeMessages(syntheticTurns);
    await ConversationDB.withCompactionLock(chatId, async (conn) => {
      await ConversationDB.saveCompactionResult(conn, {
        chatId,
        fromMessageId: uncovered[0].fromMessageId,
        toMessageId: uncovered[uncovered.length - 1].toMessageId,
        level: 2,
        summary: rolled.summary,
        decisions: rolled.decisions,
        openTasks: rolled.open_tasks,
        entities: rolled.entities,
        facts: rolled.facts,
        unresolvedQuestions: rolled.unresolved_questions,
        rollingSummary: JSON.stringify(rolled),
        tokenCount: TokenBudget.estimateTokens(JSON.stringify(rolled)),
        model: 'lunaby',
      });
    });
    return true;
  }
}

module.exports = new CompactionService();
module.exports.parseStructuredSummary = parseStructuredSummary;
