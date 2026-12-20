const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

function stubLocalModule(relativePath, exportsValue) {
  const resolved = require.resolve(relativePath);
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports: exportsValue,
  };
}

const levelCalls = [];
stubLocalModule('../src/services/database/postgres/LevelDB', {
  addXP: async (guildId, userId, gained) => {
    levelCalls.push({ guildId, userId, gained });
    return { xp: gained, level: 1, previousLevel: 1 };
  },
});

stubLocalModule('../src/services/user/BlacklistService', {});

// Cho phép test blacklistUtils ngay cả trong môi trường chưa cài discord.js.
let restoreResolve = null;
try {
  require.resolve('discord.js');
} catch {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'discord.js') {
      return {
        ActionRowBuilder: class { addComponents(...c) { this.components = c; return this; } },
        ButtonBuilder: class {
          setLabel(v) { this.label = v; return this; }
          setStyle(v) { this.style = v; return this; }
          setURL(v) { this.url = v; return this; }
        },
        ButtonStyle: { Link: 5 },
        ChannelType: { GuildText: 0 },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  restoreResolve = () => { Module._load = originalLoad; };
}

const CooldownService = require('../src/services/user/CooldownService');
const XPService = require('../src/services/user/XPService');
const { notifyBlacklistedUser } = require('../src/utils/discord/blacklistUtils');
if (restoreResolve) restoreResolve();

test('CooldownService reports the remaining time after set', async () => {
  const user = `cd-user-${Date.now()}`;
  assert.deepEqual(await CooldownService.check(user, 'ping'), { onCooldown: false, remaining: 0 });

  await CooldownService.set(user, 'ping', 5);
  const state = await CooldownService.check(user, 'ping');
  assert.equal(state.onCooldown, true);
  assert.ok(state.remaining >= 4 && state.remaining <= 5);
  assert.ok(state.expiresAtUnix >= Math.floor(Date.now() / 1000));
  assert.equal((await CooldownService.check(user, 'other')).onCooldown, false, 'cooldowns are per command');

  await CooldownService.set(user, 'zero', 0);
  assert.equal((await CooldownService.check(user, 'zero')).onCooldown, false);
});

test('XP is granted once per cooldown, even for a burst of messages', async () => {
  levelCalls.length = 0;
  const user = `xp-user-${Date.now()}`;
  const message = { author: { id: user, bot: false }, guild: { id: 'g1' }, content: 'hello there' };

  const results = await Promise.all([XPService.addXP(message), XPService.addXP(message), XPService.addXP(message)]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(levelCalls.length, 1);
  assert.equal(await XPService.addXP(message), null, 'still on cooldown');
});

test('a blacklisted user gets one notice DM per hour', async () => {
  const sent = [];
  const user = { id: `bl-user-${Date.now()}`, bot: false, send: async (payload) => { sent.push(payload); } };
  assert.equal(await notifyBlacklistedUser(user, 'spam'), true);
  assert.equal(await notifyBlacklistedUser(user, 'spam'), false);
  assert.equal(sent.length, 1);
});
