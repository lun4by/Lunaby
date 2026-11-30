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
 * Stream an answer into Discord: the first chunk is sent as a reply, later
 * chunks edit it, overflow beyond 2000 characters goes into follow-up messages.
 * `messages` must be ready to send (system prompt included).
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
          // Keep typing indicator active while stream and .edit() are still running
          if (!streamFinished) {
            typingController.refresh();
          }
        } catch {
          // Will retry on next streamed update or final send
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

    // Defense in depth: older API versions could stream the model's search plan.
    fullContent = stripToolPlan(fullContent);
    if (!fullContent || fullContent.trim().length === 0) {
      throw new Error('AI returned empty content');
    }
    // A printed tool call ({"query": ...}) is not an answer: let the non-stream fallback retry.
    if (isRawToolCall(fullContent)) {
      throw new Error('AI returned a raw tool call instead of an answer');
    }

    streamFinished = true;

    // Drain any in-flight initial send or edit before finalizing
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

    // Stream and final edit/sends are completely finished -> stop typing immediately
    typingController.stop();
    return fullContent;
  } catch (error) {
    // Let the caller reuse the half-streamed message instead of posting a second reply.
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
