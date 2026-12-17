const test = require('node:test');
const assert = require('node:assert/strict');
const BotSettingsDB = require('../src/services/database/postgres/BotSettingsDB');
const MaintenanceService = require('../src/services/system/MaintenanceService');
const maintenanceCommand = require('../src/commands/admin/maintenance');
const { checkCommandAccess } = require('../src/handlers/commands/commandGuards');
const { handleMentionMessage, reactToBotMention } = require('../src/handlers/messageHandler');
const RoleService = require('../src/services/user/RoleService');
const consentService = require('../src/services/user/consentService');
const CommandToggleDB = require('../src/services/database/postgres/CommandToggleDB');

function withMockEnv(ownerId, fn) {
  return async () => {
    const store = new Map();
    const originalOwnerId = process.env.OWNER_ID;
    const originalGet = BotSettingsDB.get;
    const originalSet = BotSettingsDB.set;
    const originalGetUserRole = RoleService.getUserRole;
    const originalHasConsented = consentService.hasUserConsented;
    const originalIsDisabled = CommandToggleDB.isCommandDisabled;

    if (ownerId === undefined) delete process.env.OWNER_ID;
    else process.env.OWNER_ID = ownerId;

    BotSettingsDB.get = async (key) => store.get(key) ?? null;
    BotSettingsDB.set = async (key, value) => {
      store.set(key, value);
      return true;
    };
    MaintenanceService.clearCache();

    try {
      await fn(store);
    } finally {
      if (originalOwnerId === undefined) delete process.env.OWNER_ID;
      else process.env.OWNER_ID = originalOwnerId;

      BotSettingsDB.get = originalGet;
      BotSettingsDB.set = originalSet;
      RoleService.getUserRole = originalGetUserRole;
      consentService.hasUserConsented = originalHasConsented;
      CommandToggleDB.isCommandDisabled = originalIsDisabled;
      MaintenanceService.clearCache();
    }
  };
}

test('MaintenanceService persists state, checks OWNER_ID strictly, and bypasses owner', withMockEnv('999000111', async () => {
  assert.equal(MaintenanceService.isOwner('999000111'), true);
  assert.equal(MaintenanceService.isOwner('123456789'), false);

  const initial = await MaintenanceService.getState();
  assert.equal(initial.enabled, false);
  assert.equal(await MaintenanceService.shouldBlockUser('123456789'), null);

  await MaintenanceService.enable({ reason: 'Nâng cấp DB', updatedBy: '999000111' });
  MaintenanceService.clearCache();

  const reloaded = await MaintenanceService.getState();
  assert.equal(reloaded.enabled, true);
  assert.equal(reloaded.reason, 'Nâng cấp DB');
  assert.equal(await MaintenanceService.shouldBlockUser('999000111'), null);
  assert.equal((await MaintenanceService.shouldBlockUser('123456789'))?.reason, 'Nâng cấp DB');

  await MaintenanceService.disable({ updatedBy: '999000111' });
  assert.equal(await MaintenanceService.isEnabled(), false);
}));

test('maintenance command allows only OWNER_ID in both slash and prefix modes', withMockEnv('999000111', async () => {
  const replies = [];
  const makeSlash = (userId, subcommand, reason = null) => ({
    user: { id: userId },
    isChatInputCommand: () => true,
    options: {
      getSubcommand: () => subcommand,
      getString: () => reason,
    },
    t: (key, opts) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    reply: async (payload) => { replies.push(payload); },
  });

  // Không phải owner sẽ bị từ chối
  await maintenanceCommand.execute(makeSlash('111222333', 'on', 'hack'));
  assert.match(replies.at(-1).content, /commands\.admin\.maintenance\.owner_only/);
  assert.equal(await MaintenanceService.isEnabled(), false);

  // Owner bật bảo trì kèm lý do qua slash
  await maintenanceCommand.execute(makeSlash('999000111', 'on', 'Update v4'));
  assert.match(replies.at(-1).content, /commands\.admin\.maintenance\.enabled_with_reason/);
  assert.equal(await MaintenanceService.isEnabled(), true);

  // Owner kiểm tra trạng thái qua prefix
  const prefixReplies = [];
  await maintenanceCommand.execute({
    user: { id: '999000111' },
    message: { content: 'l.mt status' },
    args: ['status'],
    isChatInputCommand: () => false,
    t: (key, opts) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    reply: async (payload) => { prefixReplies.push(payload); },
  });
  assert.match(prefixReplies.at(-1).content, /commands\.admin\.maintenance\.status_on/);

  // Owner tắt bảo trì qua prefix
  await maintenanceCommand.execute({
    user: { id: '999000111' },
    message: { content: 'l.mt off' },
    args: ['off'],
    isChatInputCommand: () => false,
    t: (key) => key,
    reply: async (payload) => { prefixReplies.push(payload); },
  });
  assert.match(prefixReplies.at(-1).content, /commands\.admin\.maintenance\.disabled/);
  assert.equal(await MaintenanceService.isEnabled(), false);
}));

test('checkCommandAccess enforces ownerOnly strictly and blocks non-owners during maintenance', withMockEnv('999000111', async () => {
  RoleService.getUserRole = async () => 'admin';
  consentService.hasUserConsented = async () => true;
  CommandToggleDB.isCommandDisabled = async () => false;

  // Ngay cả admin của bot (không phải OWNER_ID) cũng không thể chạy lệnh ownerOnly maintenance
  let deniedKey = null;
  let deniedInfo = null;
  const adminDenied = await checkCommandAccess({
    target: {},
    command: maintenanceCommand,
    commandName: 'maintenance',
    user: { id: '555666777' },
    member: null,
    guildId: 'g1',
    channelId: 'c1',
    deny: async (key, info) => { deniedKey = key; deniedInfo = info; },
  });
  assert.equal(adminDenied, null);
  assert.equal(deniedKey, 'system.owner_only');

  // Bật chế độ maintenance
  await MaintenanceService.enable({ reason: 'Bảo trì định kỳ', updatedBy: '999000111' });

  // Non-owner bị chặn ở command thường
  deniedKey = null;
  deniedInfo = null;
  const userBlocked = await checkCommandAccess({
    target: {},
    command: { cooldown: 3 },
    commandName: 'ping',
    user: { id: '555666777' },
    member: null,
    guildId: 'g1',
    channelId: 'c1',
    deny: async (key, info) => { deniedKey = key; deniedInfo = info; },
  });
  assert.equal(userBlocked, null);
  assert.equal(deniedKey, 'system.maintenance_active_reason');
  assert.deepEqual(deniedInfo, { reason: 'Bảo trì định kỳ' });

  // Owner vẫn được phép chạy trong thời gian maintenance
  const ownerAllowed = await checkCommandAccess({
    target: {},
    command: maintenanceCommand,
    commandName: 'maintenance',
    user: { id: '999000111' },
    member: null,
    guildId: 'g1',
    channelId: 'c1',
    deny: async () => { throw new Error('Owner should not be denied'); },
  });
  assert.deepEqual(ownerAllowed, { cooldownSeconds: 2 });
}));

test('mention chat and auto-react respect maintenance mode for non-owners', withMockEnv('999000111', async () => {
  await MaintenanceService.enable({ reason: 'Đang nâng cấp', updatedBy: '999000111' });

  const client = { user: { id: 'bot-1' } };
  const replies = [];
  const reactions = [];
  const message = {
    author: { id: '111222333', bot: false, tag: 'user#0001' },
    guild: { members: { me: { id: 'bot-1', roles: { cache: new Map() } } } },
    channel: { permissionsFor: () => ({ has: () => true }) },
    channelId: 'c1',
    content: '<@bot-1> xin chào',
    mentions: {
      everyone: false,
      users: new Map([['bot-1', { id: 'bot-1' }]]),
      roles: new Map(),
    },
    t: (key, opts) => (opts?.reason ? `${key}:${opts.reason}` : key),
    reply: async (content) => { replies.push(content); },
    react: async (emoji) => { reactions.push(emoji); },
  };

  assert.equal(await reactToBotMention(message, client), false);
  assert.deepEqual(reactions, []);

  await handleMentionMessage(message, client);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /system\.maintenance_active_reason:Đang nâng cấp/);
}));
