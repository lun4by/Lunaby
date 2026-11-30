const { DISCORD_MESSAGE_MAX_LENGTH } = require('../../config/constants');
const { splitMessageIntoChunks } = require('../text/string');

/** Reply with `text`, split into several messages when it is too long for one. */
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
 * Put the answer into a half-streamed message when there is one, so a failed
 * stream does not leave a broken reply next to the real one.
 */
async function replaceOrReply(message, partialMessage, text) {
  if (partialMessage) {
    try {
      if (text.length <= DISCORD_MESSAGE_MAX_LENGTH) {
        return await partialMessage.edit(text);
      }
      await partialMessage.delete();
    } catch {
      // Message gone or not editable: send a normal reply instead.
    }
  }
  return replyChunked(message, text);
}

module.exports = { replyChunked, replaceOrReply };
