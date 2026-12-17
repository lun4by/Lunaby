const { cleanHistory } = require('./historyCleaner');

const VALID_MSG_ROLES = new Set(['system', 'user', 'assistant']);

class Validators {
  static isValidUserId(userId) {
    return typeof userId === 'string' && userId !== 'null' && userId !== 'undefined' && userId.trim().length > 0;
  }

  static validateUserIdOrThrow(userId, context = 'operation') {
    if (!this.isValidUserId(userId)) throw new Error(`Invalid userId for ${context}: ${userId}`);
  }

  static isValidMessage(msg) {
    return Boolean(msg) && typeof msg === 'object'
      && VALID_MSG_ROLES.has(msg.role)
      && typeof msg.content === 'string'
      && msg.content.trim().length > 0;
  }

  /**
   * Chuẩn hóa danh sách tin nhắn trước khi gửi lên API: loại bỏ mục không hợp lệ,
   * bỏ turn lỗi/tràn cũ (theo historyCleaner) và gộp các turn liên tiếp cùng role.
   */
  static cleanMessages(messages) {
    if (!Array.isArray(messages)) return [];

    const result = [];
    for (const msg of cleanHistory(messages.filter((m) => this.isValidMessage(m)))) {
      const last = result[result.length - 1];
      if (last && last.role === msg.role && msg.role !== 'system') {
        last.content += `\n\n${msg.content}`;
      } else {
        result.push({ role: msg.role, content: msg.content });
      }
    }
    return result;
  }
}

module.exports = Validators;
