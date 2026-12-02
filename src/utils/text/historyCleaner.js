/**
 * Clean conversation history right before it is sent to the API.
 *
 * Stored history (PostgreSQL / in-memory buffer) is never modified. One failed
 * turn used to poison every later reply: the model either answered the failed
 * question again (orphaned user turns were merged into the next one) or copied
 * an error/refusal it had "said" earlier. This module removes those turns and
 * trims older ones so the request stays small.
 */

const envInt = (name, fallback) => {
  const value = parseInt(process.env[name], 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

const HISTORY_MAX_MESSAGES = envInt('HISTORY_MAX_MESSAGES', 24);
/** Most recent non-system messages kept untouched. */
const HISTORY_KEEP_FULL = envInt('HISTORY_KEEP_FULL', 4);
const HISTORY_OLD_ASSISTANT_CHARS = envInt('HISTORY_OLD_ASSISTANT_CHARS', 1200);
const HISTORY_OLD_USER_CHARS = envInt('HISTORY_OLD_USER_CHARS', 3000);

/** Short assistant messages matching these are error notices, not real answers. */
const ERROR_PATTERNS = [
  /^(xin lỗi|rất tiếc|sorry)[,!.]?\s+(tôi|mình|bot|hệ thống|lunaby|i)\b.{0,60}(gặp|bị)\s+(lỗi|sự cố|vấn đề)/i,
  /^(xin lỗi|sorry)[,!.]?\s+.{0,60}(không thể xử lý|không khả dụng|không phản hồi|can'?t process|unavailable)/i,
  /^\**\s*(đã\s+xảy ra\s+lỗi|có\s+lỗi\s+xảy ra)/i,
  /^\**\s*(lỗi|error|❌|⚠️)\s*[:!-]/i,
  // Raw transport errors only when they open the reply ("Request failed with status code 502",
  // "AxiosError: ETIMEDOUT"), so answers that explain an HTTP status are kept.
  /^\**\s*(?:[\w.]*error\s*:\s*)?(?:\d{3}\s+)?(request failed|stream_error|internal server error|bad gateway|service unavailable|ECONNRESET|ETIMEDOUT)\b/i,
  /^(yêu cầu|request)\s+.{0,40}(mất quá nhiều thời gian|timed?\s?out|không hợp lệ)/i,
  /^yêu cầu này liên quan đến nội dung vi phạm chính sách/i,
  /^i'?m sorry,? but i can'?t help with that\.?$/i
];
const ERROR_MAX_CHARS = 400;

const PLACEHOLDER_CONTENT = new Set(['', '...', '…', 'Calling tool...']);
const FAKE_TOOL_PATTERNS = [
  /^\s*(```(json)?\s*)?\{\s*"(name|tool|action|function)"\s*:/i,
  // Bare search arguments printed as the answer: {"query":"...","time_range":"day",...}
  /^\s*(```(json)?\s*)?(web_search\s*)?\{\s*"query"\s*:\s*"[^"]*"\s*(,[\s\S]*)?\}\s*(```)?\s*$/i,
  /waiting for tool|<\|?(tool_call|call|channel)\|?>/i
];

/**
 * A model plan leaked from a tool round ("Attempt another search with English query.").
 * Matched per sentence, English/ASCII only, so real Vietnamese answers are never touched.
 */
const TOOL_PLAN_PATTERNS = [
  // "Attempt another search with English query", "Try a different engine"
  /^(?:attempt(?:ing)?|try(?:ing)?|let me|let's|i(?:'ll| will| need to| should| must)|we need to|need to|now)\b.{0,140}\b(?:query|queries|engine|engines|web_search|tool call)\b/i,
  // "Let me search ...", "I'll look up ..."
  /^(?:let me|let's|i(?:'ll| will| need to| should| must)|we need to|now i(?:'ll| will))\s+(?:search|look ?up|browse)\b/i
];

/** Remove leaked tool-plan sentences from the start of a reply. */
function stripToolPlan(value) {
  let rest = String(value || '').trimStart();
  for (;;) {
    const match = rest.match(/^([^.!?\n]*[.!?]?)\s*/);
    const sentence = match?.[1]?.trim();
    if (!sentence || !/^[\x20-\x7E]+$/.test(sentence) || !TOOL_PLAN_PATTERNS.some(re => re.test(sentence))) break;
    rest = rest.slice(match[0].length);
  }
  return rest;
}

/** Per-turn boilerplate the bot prepends to user prompts; only the latest turn needs it. */
const USER_BOILERPLATE = [
  /\[Response guidance\][\s\S]*?\[\/Response guidance\]\s*/g
];

function text(message) {
  return typeof message?.content === 'string' ? message.content.trim() : '';
}

function isFailedAssistantMessage(message) {
  if (message?.role !== 'assistant') return false;
  const content = text(message);
  if (PLACEHOLDER_CONTENT.has(content)) return true;
  if (FAKE_TOOL_PATTERNS.some(re => re.test(content))) return true;
  return content.length <= ERROR_MAX_CHARS && ERROR_PATTERNS.some(re => re.test(content));
}

/** Cut at a line/word boundary and close an unbalanced code fence. */
function shorten(value, maxChars) {
  if (value.length <= maxChars) return value;
  let cut = value.slice(0, maxChars);
  const lastBreak = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf(' '));
  if (lastBreak > maxChars * 0.6) cut = cut.slice(0, lastBreak);
  cut = cut.trimEnd();
  if ((cut.match(/```/g) || []).length % 2 === 1) cut += '\n```';
  return `${cut}\n…`;
}

function stripBoilerplate(value) {
  return USER_BOILERPLATE.reduce((acc, re) => acc.replace(re, ''), value).trim();
}

/**
 * @param {Array<{role: string, content: string}>} messages full history incl. system messages
 * @returns {Array} cleaned copy; the input array and its messages are not mutated
 */
function cleanHistory(messages, options = {}) {
  const {
    maxMessages = HISTORY_MAX_MESSAGES,
    keepFull = HISTORY_KEEP_FULL,
    oldAssistantChars = HISTORY_OLD_ASSISTANT_CHARS,
    oldUserChars = HISTORY_OLD_USER_CHARS
  } = options;

  if (!Array.isArray(messages) || messages.length === 0) return [];

  const system = messages.filter(m => m?.role === 'system');
  const turns = messages.filter(m => m && m.role !== 'system');
  const lastIndex = turns.length - 1;

  const kept = [];
  for (let i = 0; i < turns.length; i++) {
    const message = turns[i];
    const prev = kept[kept.length - 1];

    let current = message;
    if (message.role === 'assistant' && typeof message.content === 'string') {
      const stripped = stripToolPlan(message.content);
      if (stripped !== message.content.trimStart()) current = { ...message, content: stripped };
    }

    if (i !== lastIndex && isFailedAssistantMessage(current)) {
      // Drop the failed answer and the question that produced it.
      if (prev?.role === 'user') kept.pop();
      continue;
    }

    // A user turn directly followed by another user turn never got an answer
    // (the request failed). Keep only the newer one instead of merging them.
    if (current.role === 'user' && prev?.role === 'user') kept.pop();

    kept.push(current);
  }

  let window = kept.slice(-maxMessages);
  while (window.length > 1 && window[0].role !== 'user') window = window.slice(1);

  const fullFrom = window.length - keepFull;
  const lastTurn = window.length - 1;
  const cleaned = window.map((message, index) => {
    if (typeof message.content !== 'string' || index === lastTurn) return message;
    const isOld = index < fullFrom;

    let content = message.content;
    if (message.role === 'user') {
      content = stripBoilerplate(content);
      if (isOld) content = shorten(content, oldUserChars);
    } else if (message.role === 'assistant' && isOld) {
      content = shorten(content, oldAssistantChars);
    }
    return content === message.content ? message : { ...message, content };
  });

  return [...system, ...cleaned];
}

/** True when the whole reply is a printed tool call instead of an answer. */
function isRawToolCall(value) {
  const content = String(value || '').trim();
  return content.length > 0 && content.length <= 2000 && FAKE_TOOL_PATTERNS.slice(0, 2).some(re => re.test(content));
}

module.exports = {
  cleanHistory,
  isRawToolCall,
  isFailedAssistantMessage,
  stripToolPlan,
  shorten,
  stripBoilerplate
};
