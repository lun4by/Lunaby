/**
 * Dọn sạch lịch sử hội thoại ngay trước khi gửi lên API.
 *
 * Lịch sử đã lưu (PostgreSQL / in-memory buffer) không bị thay đổi.
 * Một turn lỗi trước đây có thể làm hỏng các câu trả lời sau (model lặp lại lỗi/từ chối
 * hoặc gộp nhầm turn user bị sót). Module này loại bỏ các turn đó và cắt gọn turn cũ
 * để giữ request gọn nhẹ.
 */

const envInt = (name, fallback) => {
  const value = parseInt(process.env[name], 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

const HISTORY_MAX_MESSAGES = envInt('HISTORY_MAX_MESSAGES', 24);
/** Số tin nhắn non-system gần nhất được giữ nguyên vẹn. */
const HISTORY_KEEP_FULL = envInt('HISTORY_KEEP_FULL', 4);
const HISTORY_OLD_ASSISTANT_CHARS = envInt('HISTORY_OLD_ASSISTANT_CHARS', 1200);
const HISTORY_OLD_USER_CHARS = envInt('HISTORY_OLD_USER_CHARS', 3000);

/** Tin nhắn assistant ngắn khớp các pattern này là thông báo lỗi, không phải câu trả lời thật. */
const ERROR_PATTERNS = [
  /^(xin lỗi|rất tiếc|sorry)[,!.]?\s+(tôi|mình|bot|hệ thống|lunaby|i)\b.{0,60}(gặp|bị)\s+(lỗi|sự cố|vấn đề)/i,
  /^(xin lỗi|sorry)[,!.]?\s+.{0,60}(không thể xử lý|không khả dụng|không phản hồi|can'?t process|unavailable)/i,
  /^\**\s*(đã\s+xảy ra\s+lỗi|có\s+lỗi\s+xảy ra)/i,
  /^\**\s*(lỗi|error|❌|⚠️)\s*[:!-]/i,
  // Chỉ lọc lỗi transport thô ở đầu câu trả lời để vẫn giữ các giải thích về HTTP status.
  /^\**\s*(?:[\w.]*error\s*:\s*)?(?:\d{3}\s+)?(request failed|stream_error|internal server error|bad gateway|service unavailable|ECONNRESET|ETIMEDOUT)\b/i,
  /^(yêu cầu|request)\s+.{0,40}(mất quá nhiều thời gian|timed?\s?out|không hợp lệ)/i,
  /^yêu cầu này liên quan đến nội dung vi phạm chính sách/i,
  /^i'?m sorry,? but i can'?t help with that\.?$/i
];
const ERROR_MAX_CHARS = 400;

const PLACEHOLDER_CONTENT = new Set(['', '...', '…', 'Calling tool...']);
const FAKE_TOOL_PATTERNS = [
  /^\s*(```(json)?\s*)?\{\s*"(name|tool|action|function)"\s*:/i,
  // Tham số search thô bị in ra như câu trả lời: {"query":"...","time_range":"day",...}
  /^\s*(```(json)?\s*)?(web_search\s*)?\{\s*"query"\s*:\s*"[^"]*"\s*(,[\s\S]*)?\}\s*(```)?\s*$/i,
  /waiting for tool|<\|?(tool_call|call|channel)\|?>/i
];

/**
 * Suy nghĩ/kế hoạch gọi tool bị rò rỉ ra câu trả lời.
 * Chỉ khớp từng câu tiếng Anh/ASCII để không chạm vào nội dung tiếng Việt.
 */
const TOOL_PLAN_PATTERNS = [
  /^(?:attempt(?:ing)?|try(?:ing)?|let me|let's|i(?:'ll| will| need to| should| must)|we need to|need to|now)\b.{0,140}\b(?:query|queries|engine|engines|web_search|tool call)\b/i,
  /^(?:let me|let's|i(?:'ll| will| need to| should| must)|we need to|now i(?:'ll| will))\s+(?:search|look ?up|browse)\b/i
];

/** Loại bỏ các câu tool-plan bị rò rỉ ở đầu câu trả lời. */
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

/** Phần hướng dẫn hệ thống gắn vào prompt user ở mỗi turn; chỉ turn mới nhất cần giữ. */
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

/** Cắt chuỗi theo ranh giới dòng/từ và tự đóng code fence còn mở. */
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
 * @param {Array<{role: string, content: string}>} messages Toàn bộ lịch sử gồm cả system message
 * @returns {Array} Bản sao đã làm sạch; không thay đổi mảng và phần tử đầu vào
 */
function cleanHistory(messages, options = {}) {
  const {
    maxMessages = HISTORY_MAX_MESSAGES,
    keepFull = HISTORY_KEEP_FULL,
    oldAssistantChars = HISTORY_OLD_ASSISTANT_CHARS,
    oldUserChars = HISTORY_OLD_USER_CHARS,
    maxTokens = null,
    tokenEstimator = null,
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
      // Bỏ câu trả lời lỗi cùng câu hỏi user ngay trước nó.
      if (prev?.role === 'user') kept.pop();
      continue;
    }

    // Hai turn user liên tiếp nghĩa là turn trước không có phản hồi (request lỗi): chỉ giữ turn mới hơn.
    if (current.role === 'user' && prev?.role === 'user') kept.pop();

    kept.push(current);
  }

  let window = kept.slice(-maxMessages);
  while (window.length > 1 && window[0].role !== 'user') window = window.slice(1);

  const fullFrom = window.length - keepFull;
  const lastTurn = window.length - 1;
  let cleaned = window.map((message, index) => {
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

  if (Number.isFinite(maxTokens) && maxTokens > 0 && cleaned.length > 1) {
    const estimate = typeof tokenEstimator === 'function'
      ? tokenEstimator
      : (msg) => Math.ceil(String(msg?.content || '').length / 3) + 6;
    const totalTokens = (list) => list.reduce((sum, msg) => sum + estimate(msg), 0);
    while (cleaned.length > 1 && totalTokens(cleaned) > maxTokens) {
      cleaned = cleaned.slice(1);
      while (cleaned.length > 1 && cleaned[0].role !== 'user') cleaned = cleaned.slice(1);
    }
  }

  return [...system, ...cleaned];
}

/** Trả về true nếu toàn bộ nội dung reply chỉ là raw tool call thay vì câu trả lời. */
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
