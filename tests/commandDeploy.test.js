const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection, Routes } = require('discord.js');
const BotSettingsDB = require('../src/services/database/postgres/BotSettingsDB');
const { loadCommands } = require('../src/handlers/commands/commandRegistry');
const { deployGlobalCommands, clearLegacyGuildCommands } = require('../src/services/system/CommandDeployService');

function fakeClient({ shardId = 0, shardCount = 1, guildIds = [] } = {}) {
  const calls = [];
  const client = {
    commands: new Collection(),
    application: { id: '100000000000000001' },
    shard: { ids: [shardId], count: shardCount },
    guilds: { cache: new Map(guildIds.map((id) => [id, { id }])) },
    rest: {
      async put(route, { body }) {
        calls.push({ route, body });
        if (route.includes('broken')) throw new Error('Missing Access');
        return body;
      },
    },
  };
  loadCommands(client);
  return { client, calls };
}

function withSettings(fn) {
  return async () => {
    const store = new Map();
    const { get, set } = BotSettingsDB;
    BotSettingsDB.get = async (key) => store.get(key) ?? null;
    BotSettingsDB.set = async (key, value) => { store.set(key, value); return true; };
    try {
      await fn(store);
    } finally {
      Object.assign(BotSettingsDB, { get, set });
    }
  };
}

test('global commands deploy once from shard 0 and only when they change', withSettings(async () => {
  const { client, calls } = fakeClient();
  assert.deepEqual(await deployGlobalCommands(client), { deployed: 55 });
  assert.equal(calls[0].route, Routes.applicationCommands('100000000000000001'));
  assert.ok(calls[0].body.every((command) => command.contexts?.[0] === 0), 'commands stay out of DMs');

  assert.deepEqual(await deployGlobalCommands(client), { skipped: 'unchanged' });
  assert.equal(calls.length, 1);

  process.env.FORCE_COMMAND_DEPLOY = 'true';
  try {
    await deployGlobalCommands(client);
  } finally {
    delete process.env.FORCE_COMMAND_DEPLOY;
  }
  assert.equal(calls.length, 2);

  const other = fakeClient({ shardId: 1, shardCount: 2 });
  assert.deepEqual(await deployGlobalCommands(other.client), { skipped: 'not shard 0' });
  assert.equal(other.calls.length, 0);
}));

test('legacy guild commands are cleared once per shard', withSettings(async () => {
  const { client, calls } = fakeClient({ guildIds: ['g1', 'broken', 'g2'] });
  assert.deepEqual(await clearLegacyGuildCommands(client), { cleared: 2, failed: 1 });
  assert.deepEqual(calls.map((call) => call.body), [[], [], []]);
  assert.equal(calls[0].route, Routes.applicationGuildCommands('100000000000000001', 'g1'));

  assert.deepEqual(await clearLegacyGuildCommands(client), { skipped: 'already cleared' });
  assert.equal(calls.length, 3);

  const otherShard = fakeClient({ shardId: 1, shardCount: 2, guildIds: ['g3'] });
  assert.deepEqual(await clearLegacyGuildCommands(otherShard.client), { cleared: 1, failed: 0 });
}));
