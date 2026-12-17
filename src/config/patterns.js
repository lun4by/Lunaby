// Phân loại request khi @mention bot; cần intent rõ ràng để câu hỏi thường vẫn vào luồng chat.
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

// Yêu cầu vẽ biểu đồ/sơ đồ bằng code không phải vẽ tranh.
const IMAGE_NOT_ART_REGEX = /\b(biểu đồ|đồ thị|chart|graph|plot|diagram|sơ đồ)\b|\b(python|matplotlib|javascript|code|excel|sql)\b/iu;
const IMAGE_FILLER_SUBJECT_REGEX = /^(đi|nha|nhé|thử|đi nào|cái gì đó|gì đó|gì cũng được|something|anything|it|this|that)[.!?\s]*$/iu;

const MEMORY_COMMAND_REGEX = /^(?:nhớ lại cuộc trò chuyện|lịch sử trò chuyện|lịch sử chat|trí nhớ của bạn|bạn nhớ gì|conversation history|chat history)(?:\s+(.*))?$/iu;

// Request lập trình chỉ bổ sung hướng dẫn code vào system prompt.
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
