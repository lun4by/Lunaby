const test = require('node:test');
const assert = require('node:assert/strict');

const { cleanHistory, isFailedAssistantMessage, shorten } = require('../src/utils/text/historyCleaner');
const Validators = require('../src/utils/text/validators');

const sys = content => ({ role: 'system', content });
const user = content => ({ role: 'user', content });
const bot = content => ({ role: 'assistant', content });
const GUIDANCE = '[Response guidance]\nRespond naturally.\n[/Response guidance]\n\n';

test('isFailedAssistantMessage flags error notices, refusals, placeholders and fake tool calls', () => {
  for (const content of [
    'Xin lỗi, tôi gặp lỗi khi xử lý tin nhắn của bạn. Vui lòng thử lại sau.',
    'Xin lỗi, hệ thống AI hiện tại không khả dụng. Vui lòng thử lại sau.',
    '**Có lỗi xảy ra khi xử lý yêu cầu. Vui lòng thử lại sau!**',
    'Đã xảy ra lỗi không xác định',
    'Error: Request failed with status code 502',
    'Yêu cầu này liên quan đến nội dung vi phạm chính sách, mình hiểu bạn muốn biết nhưng mình không thể giúp với lý do an toàn.',
    '...',
    '{"name": "web_search", "arguments": {"query": "x"}}'
  ]) {
    assert.equal(isFailedAssistantMessage(bot(content)), true, content);
  }

  for (const content of [
    'Request failed with status code 502',
    'AxiosError: ETIMEDOUT',
    '503 Service Unavailable'
  ]) {
    assert.equal(isFailedAssistantMessage(bot(content)), true, content);
  }

  for (const content of [
    'HTTP 503 means Service Unavailable. Retry the request later.',
    'Mã 502 Bad Gateway nghĩa là proxy nhận phản hồi lỗi từ server phía sau.',
    'Khi axios báo "Request failed with status code 404", hãy kiểm tra lại URL.'
  ]) {
    assert.equal(isFailedAssistantMessage(bot(content)), false, content);
  }

  assert.equal(isFailedAssistantMessage(bot('Lỗi 404 nghĩa là không tìm thấy trang, bạn kiểm tra lại URL nhé.')), false);
  assert.equal(isFailedAssistantMessage(bot('Boss này dùng chiêu diện rộng, nhớ né sang trái.')), false);
  assert.equal(isFailedAssistantMessage(user('Error: Request failed')), false);
});

test('cleanHistory drops failed turns and unanswered user turns instead of merging them', () => {
  const cleaned = cleanHistory([
    sys('S'),
    user('Câu 1'), bot('Trả lời 1'),
    user('Câu 2'), bot('Xin lỗi, tôi gặp lỗi khi xử lý tin nhắn của bạn. Vui lòng thử lại sau.'),
    user('Câu 3 (stream lỗi, không có trả lời)'),
    user('Câu 3 (fallback lưu lại lần nữa)'), bot('Trả lời 3'),
    user('Câu 4')
  ]);

  assert.deepEqual(cleaned.map(m => m.content), [
    'S', 'Câu 1', 'Trả lời 1', 'Câu 3 (fallback lưu lại lần nữa)', 'Trả lời 3', 'Câu 4'
  ]);
});

test('cleanHistory strips per-turn guidance from older user turns but keeps it on the latest', () => {
  const cleaned = cleanHistory([user(`${GUIDANCE}q1`), bot('a1'), user(`${GUIDANCE}q2`)]);
  assert.equal(cleaned[0].content, 'q1');
  assert.equal(cleaned[2].content, `${GUIDANCE}q2`);
});

test('cleanHistory caps message count, starts on a user turn and shortens only old turns', () => {
  const turns = [];
  for (let i = 0; i < 30; i++) turns.push(user(`q${i}`), bot(`a${i} ${'x '.repeat(1000)}`));
  turns.push(user('latest'));

  const cleaned = cleanHistory([sys('S'), ...turns], { maxMessages: 10, keepFull: 3, oldAssistantChars: 100 });
  assert.equal(cleaned[0].role, 'system');
  assert.equal(cleaned.length, 1 + 9, 'window starts on a user turn');
  assert.equal(cleaned[1].role, 'user');
  assert.ok(cleaned[2].content.length < 120, 'old reply shortened');
  assert.ok(cleaned[cleaned.length - 2].content.length > 1000, 'recent reply kept in full');
  assert.equal(cleaned[cleaned.length - 1].content, 'latest');
});

test('cleanHistory never drops the latest message and does not mutate its input', () => {
  const input = [user('hi'), bot('...')];
  const snapshot = JSON.stringify(input);
  assert.deepEqual(cleanHistory(input).map(m => m.content), ['hi', '...']);
  assert.equal(JSON.stringify(input), snapshot);
});

test('shorten closes an unbalanced code fence', () => {
  const out = shorten('```js\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```', 30);
  assert.equal((out.match(/```/g) || []).length % 2, 0);
});

test('Validators.cleanMessages applies history cleanup before merging roles', () => {
  const out = Validators.cleanMessages([
    sys('S'),
    user('Câu 1'), bot('Đã xảy ra lỗi không xác định'),
    user('Câu 2'),
    { role: 'user', content: '   ' },
    user('Câu 3')
  ]);
  assert.deepEqual(out, [sys('S'), user('Câu 3')]);
});

const { stripToolPlan } = require('../src/utils/text/historyCleaner');

test('stripToolPlan removes leaked English search plans but keeps real answers', () => {
  assert.equal(stripToolPlan('Attempt another search with English query.Attempt search again with different engine.'), '');
  assert.equal(stripToolPlan("Let me search for the latest CN patch.\n\nBản CN mới nhất là Thương Lan."), 'Bản CN mới nhất là Thương Lan.');
  assert.equal(stripToolPlan('Bản CN mới nhất là Thương Lan. Try it out!'), 'Bản CN mới nhất là Thương Lan. Try it out!');
  // Giữ nguyên câu trả lời tiếng Anh hợp lệ dù có nhắc đến từ search.
  assert.equal(stripToolPlan('Try restarting your router, then search again.'), 'Try restarting your router, then search again.');
  assert.equal(stripToolPlan('You can search the wiki for boss guides.'), 'You can search the wiki for boss guides.');
});

test('cleanHistory drops a turn whose reply was only a leaked search plan', () => {
  const cleaned = cleanHistory([
    user('bản CN mới nhất có gì'),
    bot('Attempt another search with English query.Attempt search again with different engine.'),
    user('trả lời lại đi')
  ]);
  assert.deepEqual(cleaned.map(m => m.content), ['trả lời lại đi']);
});

const { isRawToolCall } = require('../src/utils/text/historyCleaner');

test('isRawToolCall flags printed search arguments, and cleanHistory drops that turn', () => {
  const leaked = '{"query":"Nghịch Thủy Hàn cập nhật ngày 30/11/2026","time_range":"day","engines":["duckduckgo"],"language":"vi","max_results":10}';
  assert.equal(isRawToolCall(leaked), true);
  assert.equal(isRawToolCall('```json\n{"query":"x"}\n```'), true);
  assert.equal(isRawToolCall('{"name":"web_search","arguments":{"query":"x"}}'), true);
  assert.equal(isRawToolCall('Bạn có thể gửi {"query":"x"} lên API.'), false);
  assert.equal(isRawToolCall('Bản TW mới nhất là V2.3.3.'), false);

  const cleaned = cleanHistory([user('báo mới ngày hôm nay'), bot(leaked), user('sao lại ra json')]);
  assert.deepEqual(cleaned.map(m => m.content), ['sao lại ra json']);
});
