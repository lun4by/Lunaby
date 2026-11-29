const test = require('node:test');
const assert = require('node:assert/strict');

const { createTypingController } = require('../src/utils/discord/typingUtils');

const aiCorePath = require.resolve('../src/services/ai/AICore');
const mockAiCore = {
  processChatStream: async () => ({ content: '' }),
  normalizeApiError: (err) => err
};
require.cache[aiCorePath] = {
  id: aiCorePath,
  filename: aiCorePath,
  loaded: true,
  exports: mockAiCore
};

const { sendStreamingMessage } = require('../src/services/ai/StreamingService');

test('createTypingController starts, refreshes, pauses, resumes, and permanently stops sendTyping', async () => {
  let typingCalls = 0;
  const channel = {
    sendTyping: async () => {
      typingCalls++;
    }
  };

  const controller = createTypingController(channel, 25);
  controller.start();
  assert.equal(typingCalls, 1);

  controller.refresh();
  assert.equal(typingCalls, 2);

  await new Promise(resolve => setTimeout(resolve, 65));
  assert.ok(typingCalls >= 3);

  controller.pause();
  const pausedCount = typingCalls;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(typingCalls, pausedCount);

  controller.resume();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.ok(typingCalls > pausedCount);

  controller.stop();
  assert.equal(controller.isStopped(), true);
  const stoppedCount = typingCalls;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(typingCalls, stoppedCount);
});

test('sendStreamingMessage keeps typing active during stream edits and stops immediately after final edit completes', async () => {
  const events = [];
  const originalProcessChatStream = mockAiCore.processChatStream;

  mockAiCore.processChatStream = async (_messages, _config, onContent) => {
    await onContent('Hello ', 'Hello ');
    await new Promise(resolve => setTimeout(resolve, 35));
    await onContent('world!', 'Hello world!');
    return { content: 'Hello world!' };
  };

  try {
    const channel = {
      async sendTyping() {
        events.push('sendTyping');
      },
      async send(text) {
        events.push(`send:${text}`);
        return {
          content: text,
          async edit(newText) {
            events.push(`edit:${newText}`);
          }
        };
      }
    };

    const typingController = createTypingController(channel, 15).start();
    const replyToMessage = {
      async reply(text) {
        events.push(`reply:${text}`);
        return {
          content: text,
          async edit(newText) {
            events.push(`edit:${newText}`);
          }
        };
      }
    };

    const result = await sendStreamingMessage(
      channel,
      [{ role: 'user', content: 'Hi' }],
      { typingController },
      replyToMessage
    );

    assert.equal(result, 'Hello world!');
    assert.equal(typingController.isStopped(), true);

    const firstReplyIdx = events.findIndex(e => e.startsWith('reply:'));
    const finalEditIdx = events.findLastIndex(e => e.startsWith('edit:'));
    assert.ok(firstReplyIdx >= 0, 'Expected initial reply');
    assert.ok(finalEditIdx > firstReplyIdx, 'Expected edit during stream');

    // Typing MUST have remained active (refreshed/interval) between initial reply and final edit
    const typingDuringStream = events.slice(firstReplyIdx + 1, finalEditIdx).filter(e => e === 'sendTyping');
    assert.ok(typingDuringStream.length >= 1, 'Expected typing to stay active while streaming and editing');

    // Zero sendTyping calls may happen after final edit finishes
    const countAfterFinish = events.length;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(events.length, countAfterFinish, 'Expected zero sendTyping calls after stream and final edit complete');
  } finally {
    mockAiCore.processChatStream = originalProcessChatStream;
  }
});

test('sendStreamingMessage keeps external typingController alive if streaming fails before finishing, and stops owned controller', async () => {
  const originalProcessChatStream = mockAiCore.processChatStream;
  mockAiCore.processChatStream = async () => {
    throw new Error('Stream failed before first token');
  };

  try {
    let ownedTypingCalls = 0;
    const channel = {
      async sendTyping() {
        ownedTypingCalls++;
      },
      async send() {
        throw new Error('Should not send');
      }
    };

    await assert.rejects(
      () => sendStreamingMessage(channel, [{ role: 'user', content: 'Hi' }])
    );
    const countRightAfterReject = ownedTypingCalls;
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(ownedTypingCalls, countRightAfterReject);

    const externalController = createTypingController(channel, 50).start();
    await assert.rejects(
      () => sendStreamingMessage(channel, [{ role: 'user', content: 'Hi' }], { typingController: externalController })
    );
    assert.equal(externalController.isStopped(), false);
    externalController.stop();
  } finally {
    mockAiCore.processChatStream = originalProcessChatStream;
  }
});
