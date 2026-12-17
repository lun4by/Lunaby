const test = require('node:test');
const assert = require('node:assert/strict');

function stubModule(relativePath, exportsValue) {
  const resolved = require.resolve(relativePath);
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports: exportsValue,
  };
}

const constants = require('../src/config/constants');
const CooldownService = require('../src/services/user/CooldownService');

const mockQuotaRows = new Map();
const mockRoles = new Map();

const mockQuotaDB = {
  get: async (userId) => mockQuotaRows.get(userId) || null,
  create: async (userId, limitPeriod, imageLimitPeriod, now = Date.now()) => {
    const row = {
      userId,
      messageUsage: { current: 0, total: 0 },
      imageUsage: { current: 0, total: 0 },
      limits: { period: limitPeriod, imagePeriod: imageLimitPeriod },
      periodStart: now,
      createdAt: now,
      updatedAt: now,
    };
    mockQuotaRows.set(userId, row);
    return row;
  },
  resetCurrentUsage: async (userId, now = Date.now()) => {
    const row = mockQuotaRows.get(userId);
    if (row) {
      row.messageUsage.current = 0;
      row.imageUsage.current = 0;
      row.periodStart = now;
    }
  },
  recordUsage: async (userId, type, amount) => {
    const row = mockQuotaRows.get(userId);
    if (!row) return;
    if (type === 'image') {
      row.imageUsage.current += amount;
      row.imageUsage.total += amount;
    } else {
      row.messageUsage.current += amount;
      row.messageUsage.total += amount;
    }
  },
  addLimit: async (userId, amount) => {
    const row = mockQuotaRows.get(userId);
    if (row && row.limits.imagePeriod !== -1) {
      row.limits.imagePeriod = Math.max(0, row.limits.imagePeriod + amount);
    }
  },
  setLimits: async (userId, limit, imageLimit) => {
    const row = mockQuotaRows.get(userId);
    if (row) row.limits = { period: limit, imagePeriod: imageLimit };
  },
};

const mockRoleService = {
  getUserRole: async (userId) => mockRoles.get(userId) || 'user',
  isPrivilegedRole: (role) => role === 'owner' || role === 'admin',
};

let chatCalls = 0;
const mockChatService = {
  buildMessages: async ({ content }) => {
    chatCalls++;
    return [{ role: 'system', content: 'sys' }, { role: 'user', content }];
  },
  saveExchange: async () => {},
};

const mockStreamingService = {
  sendStreamingMessage: async () => 'Chào bạn!',
};

const mockAICore = {
  isContextLengthError: () => false,
  normalizeApiError: (e) => e,
};

stubModule('../src/services/database/postgres/QuotaDB', mockQuotaDB);
stubModule('../src/services/user/RoleService', mockRoleService);
stubModule('../src/services/ai/ChatService', mockChatService);
stubModule('../src/services/ai/AICore', mockAICore);
stubModule('../src/services/ai/StreamingService', mockStreamingService);

const QuotaService = require('../src/services/user/QuotaService');
const { handleChatRequest } = require('../src/handlers/messageHandlers/chatRequestHandler');

test('constants set chat unlimited for all roles while keeping image quota and chat cooldown', () => {
  assert.deepEqual(constants.ROLE_LIMITS, {
    owner: -1,
    admin: -1,
    pro: -1,
    user: -1,
  });
  assert.deepEqual(constants.ROLE_IMAGE_LIMITS, {
    owner: -1,
    admin: -1,
    pro: 15,
    user: 5,
  });
  assert.ok(constants.CHAT_COOLDOWN_SECONDS > 0);
});

test('QuotaService upgrades legacy chat limit to unlimited while still enforcing image quota', async () => {
  mockQuotaRows.set('legacy-user', {
    userId: 'legacy-user',
    messageUsage: { current: 60, total: 60 },
    imageUsage: { current: 5, total: 5 },
    limits: { period: 60, imagePeriod: 5 },
    periodStart: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const chatCheck = await QuotaService.canUseMessages('legacy-user', 1);
  assert.equal(chatCheck.allowed, true);
  assert.equal(chatCheck.limit, -1);

  const imageCheck = await QuotaService.canUseImages('legacy-user', 1);
  assert.equal(imageCheck.allowed, false);
  assert.equal(imageCheck.limit, 5);

  await QuotaService.addQuota('legacy-user', 3);
  const afterAdd = await QuotaService.canUseImages('legacy-user', 1);
  assert.equal(afterAdd.allowed, true);
  assert.equal(afterAdd.limit, 8);
});

test('handleChatRequest blocks rapid spam via cooldown and allows privileged roles to bypass', async () => {
  chatCalls = 0;
  const replies = [];
  let typingStopped = 0;

  const makeMessage = (userId) => ({
    author: { id: userId, username: userId },
    channel: {},
    t: (key, vars = {}) => `${key}:${vars.remaining ?? ''}`,
    reply: async (text) => {
      replies.push(text);
    },
  });

  const typingController = {
    stop: () => { typingStopped++; },
  };

  await handleChatRequest(makeMessage('spammer-1'), 'tin 1', { typingController });
  assert.equal(chatCalls, 1);

  // Request thứ hai gửi dồn dập phải bị cooldown chống spam chặn trước khi gọi ChatService
  await handleChatRequest(makeMessage('spammer-1'), 'tin 2', { typingController });
  assert.equal(chatCalls, 1);
  assert.equal(typingStopped, 1);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /^system\.chat_cooldown_wait:/);

  // Admin bỏ qua chat cooldown
  mockRoles.set('admin-1', 'admin');
  await handleChatRequest(makeMessage('admin-1'), 'admin 1', { typingController });
  await handleChatRequest(makeMessage('admin-1'), 'admin 2', { typingController });
  assert.equal(chatCalls, 3);
  CooldownService.cleanup();
});

test('vi.json and en.json share identical locale keys including chat_cooldown_wait', () => {
  const vi = require('../src/locales/vi.json');
  const en = require('../src/locales/en.json');
  assert.ok(vi.system.chat_cooldown_wait);
  assert.ok(en.system.chat_cooldown_wait);

  const flatten = (obj, prefix = '') => Object.keys(obj).flatMap((k) => {
    const p = prefix ? `${prefix}.${k}` : k;
    return obj[k] && typeof obj[k] === 'object' && !Array.isArray(obj[k]) ? flatten(obj[k], p) : [p];
  }).sort();

  assert.deepEqual(flatten(vi), flatten(en));
});
