const {
  MODEL_CONTEXT_TOKENS,
  MODEL_OUTPUT_RESERVE_TOKENS,
  TOOL_RESULT_RESERVE_TOKENS,
  CONTEXT_SAFETY_MARGIN_TOKENS,
  CONTEXT_BUDGET_RATIOS,
} = require('../../config/constants');

const MIN_CALIBRATION = 0.7;
const MAX_CALIBRATION = 2.0;

/** Ước lượng token bảo thủ cho tiếng Việt, code, JSON và hiệu chỉnh theo `prompt_tokens` của API. */
class TokenBudget {
  constructor() {
    this.calibrationFactor = 1.0;
  }

  estimateTokens(text) {
    if (text === null || text === undefined) return 0;
    const str = typeof text === 'string' ? text : JSON.stringify(text);
    if (!str) return 0;

    let nonAscii = 0;
    for (let i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) > 127) nonAscii++;
    }
    const ascii = str.length - nonAscii;
    const raw = (ascii / 3.6) + (nonAscii / 2.4);
    return Math.max(1, Math.ceil(raw * this.calibrationFactor));
  }

  estimateMessageTokens(message) {
    if (!message) return 0;
    const framing = message.role === 'user' ? 4 : 6;
    return framing
      + this.estimateTokens(message.content)
      + this.estimateTokens(message.name)
      + this.estimateTokens(message.tool_calls)
      + this.estimateTokens(message.tool_call_id);
  }

  estimateMessagesTokens(messages = []) {
    let total = 64;
    for (const msg of messages) total += this.estimateMessageTokens(msg);
    return total;
  }

  /** Hiệu chỉnh hệ số token bằng EMA dựa trên `usage.prompt_tokens` từ LunabyAPI. */
  calibrate(estimatedPromptTokens, actualPromptTokens) {
    if (!Number.isFinite(estimatedPromptTokens) || estimatedPromptTokens <= 50) return this.calibrationFactor;
    if (!Number.isFinite(actualPromptTokens) || actualPromptTokens <= 0) return this.calibrationFactor;

    const observedMultiplier = this.calibrationFactor * (actualPromptTokens / estimatedPromptTokens);
    const clamped = Math.max(MIN_CALIBRATION, Math.min(MAX_CALIBRATION, observedMultiplier));
    this.calibrationFactor = Number((this.calibrationFactor * 0.8 + clamped * 0.2).toFixed(4));
    return this.calibrationFactor;
  }

  resetCalibration() {
    this.calibrationFactor = 1.0;
  }

  computeBudget({ scale = 1, hasTools = true } = {}) {
    const toolReserve = hasTools ? TOOL_RESULT_RESERVE_TOKENS : 0;
    const rawAvailable = Math.max(
      1024,
      MODEL_CONTEXT_TOKENS - MODEL_OUTPUT_RESERVE_TOKENS - toolReserve - CONTEXT_SAFETY_MARGIN_TOKENS
    );
    const inputBudget = Math.max(1024, Math.floor(rawAvailable * Math.max(0.1, Math.min(1, scale))));

    return {
      inputBudget,
      system: Math.floor(inputBudget * CONTEXT_BUDGET_RATIOS.system),
      instructions: Math.floor(inputBudget * CONTEXT_BUDGET_RATIOS.instructions),
      memory: Math.floor(inputBudget * CONTEXT_BUDGET_RATIOS.memory),
      summary: Math.floor(inputBudget * CONTEXT_BUDGET_RATIOS.summary),
      recentMessages: Math.floor(inputBudget * CONTEXT_BUDGET_RATIOS.recentMessages),
      retrievedHistory: Math.floor(inputBudget * CONTEXT_BUDGET_RATIOS.retrievedHistory),
      flex: Math.floor(inputBudget * CONTEXT_BUDGET_RATIOS.flex),
    };
  }

  /** Cắt text theo ranh giới dòng/từ để khớp `maxTokens` và đóng code fence bị lẻ. */
  truncateToTokenLimit(text, maxTokens, { suffix = '\n…' } = {}) {
    if (!text || typeof text !== 'string') return '';
    if (maxTokens <= 0) return '';
    if (this.estimateTokens(text) <= maxTokens) return text;

    const suffixTokens = this.estimateTokens(suffix);
    const target = Math.max(1, maxTokens - suffixTokens - 4);
    let low = 0;
    let high = text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (this.estimateTokens(text.slice(0, mid)) <= target) low = mid;
      else high = mid - 1;
    }

    let cut = text.slice(0, low);
    const lastBreak = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf(' '));
    if (lastBreak > cut.length * 0.6) cut = cut.slice(0, lastBreak);
    cut = cut.trimEnd();
    if ((cut.match(/```/g) || []).length % 2 === 1) cut += '\n```';
    return cut ? `${cut}${suffix}` : '';
  }
}

module.exports = new TokenBudget();
module.exports.TokenBudget = TokenBudget;
