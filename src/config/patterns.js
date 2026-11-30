/**
 * Request detection for @mention messages. Each pattern needs an explicit
 * intent so ordinary questions ("tạo kế hoạch học", "lịch sử Việt Nam") stay chat.
 */

// "vẽ cho mình con mèo", "tạo ảnh một chú chó", "draw a cat", "generate an image of ...". Group 1 is the subject.
const IMAGE_COMMAND_REGEX = /^(?:hãy\s+|làm ơn\s+|please\s+)?(?:vẽ|phác họa|draw|sketch|tạo\s+(?:cho\s+(?:tôi|mình|em|anh|chị|tớ|tao|bạn)\s+)?(?:một\s+|1\s+)?(?:cái\s+|bức\s+|tấm\s+)?(?:hình|ảnh|tranh)(?:\s+ảnh)?|(?:generate|create|make)\s+(?:an?\s+)?(?:image|picture|drawing|art))(?:\s+(?:cho\s+(?:tôi|mình|em|anh|chị|tớ|tao|bạn)|of|for\s+me))?(?:\s+(?:một|1|a|an))?(?:\s+(?:cái|bức|tấm))?(?:\s+(?:hình|ảnh|tranh)(?:\s+ảnh)?)?(?:\s+về)?\s+(.+)$/iu;

// "lịch sử trò chuyện", "bạn nhớ gì về mình", "conversation history". Group 1 is the rest of the request.
const MEMORY_COMMAND_REGEX = /^(?:nhớ lại cuộc trò chuyện|lịch sử trò chuyện|lịch sử chat|trí nhớ của bạn|bạn nhớ gì|conversation history|chat history)(?:\s+(.*))?$/iu;

// Programming requests: adds coding guidance to the system prompt, nothing else.
const CODE_COMMAND_REGEX = /```|\b(?:viết code|đoạn code|code|lập trình|debug|refactor|function|javascript|typescript|python|java|php|c\+\+|c#|golang|rust|kotlin|swift|sql|html|css|node\.?js|regex|api)\b/i;

const MEMORY_ANALYSIS_SUMMARY_KEYWORDS = ['ngắn gọn', 'tóm tắt', 'summary'];
const MEMORY_ANALYSIS_DETAILED_KEYWORDS = ['đầy đủ', 'chi tiết', 'full', 'detail'];

module.exports = {
  IMAGE_COMMAND_REGEX,
  MEMORY_COMMAND_REGEX,
  CODE_COMMAND_REGEX,
  MEMORY_ANALYSIS_SUMMARY_KEYWORDS,
  MEMORY_ANALYSIS_DETAILED_KEYWORDS,
};
