const test = require('node:test');
const assert = require('node:assert/strict');
const { Lunaby } = require('lunaby-sdk');

const AICore = require('../src/services/ai/AICore');
const MemoryService = require('../src/services/ai/MemoryService');
const { parseExtraction, EXTRACTION_RESPONSE_FORMAT } = MemoryService;

test('parseExtraction reads a bare JSON-mode reply and still copes with extra text', () => {
  const bare = '{"extracted":true,"personalInfo":{"name":"An"}}';
  assert.deepEqual(parseExtraction(bare), { extracted: true, personalInfo: { name: 'An' } });
  assert.deepEqual(parseExtraction(`Sure: ${bare} done`), { extracted: true, personalInfo: { name: 'An' } });
  assert.equal(parseExtraction('{"extracted":false}'), null);
  assert.equal(parseExtraction('[1,2]'), null);
  assert.equal(parseExtraction('not json'), null);
});

test('memory extraction asks LunabyAPI for json_object through the SDK', async () => {
  const sentBodies = [];
  const fakeFetch = async (url, init) => {
    sentBodies.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      id: 'c1',
      object: 'chat.completion',
      created: 1,
      model: 'lunaby-pro',
      choices: [{ index: 0, message: { role: 'assistant', content: '{"extracted":false}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const originalApi = AICore.api;
  const originalGetUserMemory = MemoryService.getUserMemory;
  AICore.api = new Lunaby({ apiKey: 'test-key', baseURL: 'http://lunaby.test/v1', fetch: fakeFetch });
  MemoryService.getUserMemory = async () => ({ privacy: { allowMemoryStorage: true, allowPersonalInfoExtraction: true } });
  try {
    const result = await MemoryService.extractMemoryFromConversation('u1', 'Mình tên An, mình thích mèo lắm', 'Chào An!');
    assert.equal(result, null, 'nothing to remember');
  } finally {
    AICore.api = originalApi;
    MemoryService.getUserMemory = originalGetUserMemory;
  }

  assert.equal(sentBodies.length, 1);
  const { url, body } = sentBodies[0];
  assert.match(url, /\/chat\/completions$/);
  assert.deepEqual(body.response_format, EXTRACTION_RESPONSE_FORMAT);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.stream, false);
  assert.equal(body.temperature, 0.3);
});
