/**
 * Request detection for @mention messages. Each pattern needs an explicit
 * intent so ordinary questions ("tạo kế hoạch học", "lịch sử Việt Nam") stay chat.
 */

// Image requests: an explicit drawing verb, then the subject (group 1).
// "vẽ (giúp/cho) mình con mèo", "tạo/làm một bức tranh hoàng hôn", "minh họa ...",
// "draw/paint me a dragon", "generate an image of ...", "image of a sunset".
const PRONOUN = '(?:tôi|mình|em|anh|chị|tớ|tao|bạn|me)';
const IMAGE_COMMAND_REGEX = new RegExp(
  '^(?:hãy\\s+|làm ơn\\s+|please\\s+)?'
  + '(?:vẽ|phác họa|minh họa|draw|sketch|paint|illustrate'
  + '|(?:tạo|làm)\\s+(?:(?:giúp|cho)\\s+' + PRONOUN + '\\s+)?(?:một\\s+|1\\s+)?(?:cái\\s+|bức\\s+|tấm\\s+)?(?:hình|ảnh|tranh)(?:\\s+ảnh)?'
  + '|(?:generate|create|make)\\s+(?:an?\\s+)?(?:image|picture|drawing|art|illustration)'
  + '|(?:an?\\s+)?(?:image|picture|drawing)\\s+of)'
  + '(?:\\s+(?:giúp|cho|hộ|for)(?:\\s+' + PRONOUN + ')?|\\s+me)?'
  + '(?:\\s+(?:một|1|a|an|of))?'
  + '(?:\\s+(?:cái|bức|tấm))?'
  + '(?:\\s+(?:hình|ảnh|tranh)(?:\\s+ảnh)?)?'
  + '(?:\\s+về)?'
  + '\\s+(.+)$',
  'iu'
);

/** Drawing requests that are really about code or charts ("vẽ biểu đồ bằng python"). */
const IMAGE_NOT_ART_REGEX = /\b(biểu đồ|đồ thị|chart|graph|plot|diagram|sơ đồ)\b|\b(python|matplotlib|javascript|code|excel|sql)\b/iu;
/** Subjects too empty to draw ("vẽ đi", "vẽ cái gì đó"). */
const IMAGE_FILLER_SUBJECT_REGEX = /^(đi|nha|nhé|thử|đi nào|cái gì đó|gì đó|gì cũng được|something|anything|it|this|that)[.!?\s]*$/iu;

// "lịch sử trò chuyện", "bạn nhớ gì về mình", "conversation history". Group 1 is the rest of the request.
const MEMORY_COMMAND_REGEX = /^(?:nhớ lại cuộc trò chuyện|lịch sử trò chuyện|lịch sử chat|trí nhớ của bạn|bạn nhớ gì|conversation history|chat history)(?:\s+(.*))?$/iu;

// Programming requests: adds coding guidance to the system prompt, nothing else.
const CODE_COMMAND_REGEX = /```|\b(?:viết code|đoạn code|code|lập trình|debug|refactor|function|javascript|typescript|python|java|php|c\+\+|c#|golang|rust|kotlin|swift|sql|html|css|node\.?js|regex|api)\b/i;

const MEMORY_ANALYSIS_SUMMARY_KEYWORDS = ['ngắn gọn', 'tóm tắt', 'summary'];
const MEMORY_ANALYSIS_DETAILED_KEYWORDS = ['đầy đủ', 'chi tiết', 'full', 'detail'];

module.exports = {
  IMAGE_COMMAND_REGEX,
  IMAGE_NOT_ART_REGEX,
  IMAGE_FILLER_SUBJECT_REGEX,
  MEMORY_COMMAND_REGEX,
  CODE_COMMAND_REGEX,
  MEMORY_ANALYSIS_SUMMARY_KEYWORDS,
  MEMORY_ANALYSIS_DETAILED_KEYWORDS,
};
