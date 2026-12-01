const test = require('node:test');
const assert = require('node:assert/strict');
const { IMAGE_FILLER_SUBJECT_REGEX } = require('../src/config/patterns');
const ChatService = require('../src/services/ai/ChatService');

const detect = (text) => ChatService.detectRequestType(text);

test('image requests are detected and the subject is clean', () => {
  const cases = {
    'vẽ giúp mình con mèo': 'con mèo',
    'hãy vẽ cho mình một con mèo': 'con mèo',
    'vẽ cho tôi 1 bức ảnh hoàng hôn': 'hoàng hôn',
    'tạo cho mình một bức tranh về biển': 'biển',
    'tạo ảnh một chú chó': 'chú chó',
    'làm một bức tranh hoàng hôn': 'hoàng hôn',
    'minh họa một con mèo': 'con mèo',
    'draw me a dragon': 'dragon',
    'paint a cat': 'cat',
    'image of a sunset': 'sunset',
    'generate an image of a castle': 'a castle',
  };
  for (const [text, subject] of Object.entries(cases)) {
    const request = detect(text);
    assert.equal(request.type, 'image', text);
    assert.equal(request.match[1].trim(), subject, text);
  }
});

test('questions about drawing, plans and charts are not image requests', () => {
  for (const text of ['bạn vẽ được không', 'cách vẽ mắt anime', 'tạo một kế hoạch học tập', 'làm bài tập giúp mình']) {
    assert.notEqual(detect(text).type, 'image', text);
  }
  assert.equal(detect('vẽ biểu đồ doanh thu bằng python').type, 'code');
});

test('empty subjects are asked about instead of drawn', () => {
  for (const subject of ['đi', 'thử', 'gì cũng được', 'something']) {
    assert.equal(IMAGE_FILLER_SUBJECT_REGEX.test(subject), true, subject);
  }
  assert.equal(IMAGE_FILLER_SUBJECT_REGEX.test('con mèo'), false);
});
