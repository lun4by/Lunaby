const AICore = require('./AICore');
const { DISCORD_MESSAGE_MAX_LENGTH } = require('../../config/constants');
const { createTypingController } = require('../../utils/discord/typingUtils');
const { stripToolPlan, isRawToolCall } = require('../../utils/text/historyCleaner');

function splitByLength(text, maxLength) {
  const chunks = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + maxLength, text.length);
    if (end < text.length) {
      while (end > start && text[end] !== ' ' && text[end] !== '\n') end--;
      if (end === start) end = start + maxLength;
    }

    chunks.push(text.substring(start, end));
    start = end + (text[end] === ' ' || text[end] === '\n' ? 1 : 0);
  }

  return chunks;
}

/**
 * Stream câu trả lời lên Discord: chunk đầu reply trực tiếp, các chunk sau edit dần,
 * phần vượt quá 2000 ký tự được tách sang các tin nhắn nối tiếp.
 */
async function sendStreamingMessage(channel, messages, config = {}, replyToMessage = null) {
  if (!messages?.length) throw new Error('No messages to send');

  const { typingController: externalTypingController, ...aiConfig } = config;
  const ownsTypingController = !externalTypingController;
  const typingController = externalTypingController || createTypingController(channel);
  const requestConfig = aiConfig;

  if (ownsTypingController) {
    typingController.start();
  }

  let sentMessage = null;
  let displayPromise = null;
  let pendingAccumulated = null;
  let streamFinished = false;

  const sendOrReply = (text) => (
    replyToMessage ? replyToMessage.reply(text) : channel.send(text)
  );

  const runDisplayQueue = async () => {
    while (pendingAccumulated !== null) {
      const currentAccum = pendingAccumulated;
      pendingAccumulated = null;

      const textToUpdate = currentAccum.substring(0, DISCORD_MESSAGE_MAX_LENGTH);
      if (!textToUpdate.trim()) {
        continue;
      }

      if (!sentMessage) {
        try {
          sentMessage = await sendOrReply(textToUpdate);
          if (!streamFinished) {
            typingController.refresh();
          }
        } catch {
        }
        continue;
      }

      if (currentAccum.length <= DISCORD_MESSAGE_MAX_LENGTH) {
        try {
          await sentMessage.edit(textToUpdate);
        } catch (e) {
          if (e.code === 10008) sentMessage = null;
        }
      }
    }
  };

  const enqueueDisplayUpdate = (accumulated) => {
    pendingAccumulated = accumulated;
    if (!displayPromise) {
      displayPromise = runDisplayQueue().finally(() => {
        displayPromise = null;
      });
    }
  };

  try {
    let fullContent = '';

    try {
      const result = await AICore.processChatStream(
        messages,
        requestConfig,
        async (_chunk, accumulated) => {
          enqueueDisplayUpdate(accumulated);
        }
      );
      fullContent = result.content;
    } catch (error) {
      throw AICore.normalizeApiError(error);
    }

    fullContent = stripToolPlan(fullContent);
    if (!fullContent || fullContent.trim().length === 0) {
      throw new Error('AI returned empty content');
    }
    // Nếu stream trả về raw tool call thay vì câu trả lời thì fallback sang non-stream.
    if (isRawToolCall(fullContent)) {
      throw new Error('AI returned a raw tool call instead of an answer');
    }

    streamFinished = true;

    pendingAccumulated = null;
    if (displayPromise) {
      await displayPromise;
    }

    if (fullContent.length <= DISCORD_MESSAGE_MAX_LENGTH) {
      if (sentMessage) {
        if (sentMessage.content !== fullContent) {
          await sentMessage.edit(fullContent);
        }
      } else {
        sentMessage = await sendOrReply(fullContent);
      }
    } else {
      const first = fullContent.substring(0, DISCORD_MESSAGE_MAX_LENGTH);
      if (sentMessage) {
        if (sentMessage.content !== first) {
          await sentMessage.edit(first);
        }
      } else {
        sentMessage = await sendOrReply(first);
      }

      for (const chunk of splitByLength(fullContent.substring(DISCORD_MESSAGE_MAX_LENGTH), DISCORD_MESSAGE_MAX_LENGTH)) {
        await channel.send(chunk);
      }
    }

    typingController.stop();
    return fullContent;
  } catch (error) {
    // Gắn lại tin nhắn đã stream dở để caller reuse thay vì gửi thêm reply mới.
    if (sentMessage && error && typeof error === 'object') {
      error.partialMessage = sentMessage;
    }
    throw error;
  } finally {
    if (ownsTypingController) {
      typingController.stop();
    }
  }
}

module.exports = { sendStreamingMessage, splitByLength };
