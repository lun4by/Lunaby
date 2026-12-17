const { DISCORD_MESSAGE_MAX_LENGTH } = require('../../config/constants');
const { splitMessageIntoChunks } = require('../text/string');

/** Gửi `text` qua reply, tự chia thành nhiều tin nhắn nếu vượt quá giới hạn độ dài. */
async function replyChunked(message, text) {
  if (text.length <= DISCORD_MESSAGE_MAX_LENGTH) {
    return message.reply(text);
  }
  let last = null;
  for (const chunk of splitMessageIntoChunks(text, DISCORD_MESSAGE_MAX_LENGTH)) {
    last = await message.reply(chunk);
  }
  return last;
}

/**
 * Ghi câu trả lời vào tin nhắn đang stream dở nếu có, để stream lỗi không
 * để lại một reply dang dở bên cạnh câu trả lời hoàn chỉnh.
 */
async function replaceOrReply(message, partialMessage, text) {
  if (partialMessage) {
    try {
      if (text.length <= DISCORD_MESSAGE_MAX_LENGTH) {
        return await partialMessage.edit(text);
      }
      await partialMessage.delete();
    } catch {
      // Tin nhắn đã bị xóa hoặc không thể chỉnh sửa: gửi reply mới thay thế.
    }
  }
  return replyChunked(message, text);
}

module.exports = { replyChunked, replaceOrReply };
