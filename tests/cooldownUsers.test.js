const test = require('node:test');
const assert = require('node:assert/strict');

const CooldownService = require('../src/services/user/CooldownService');
const XPService = require('../src/services/user/XPService');
const LevelDB = require('../src/services/database/maria/LevelDB');
const { notifyBlacklistedUser } = require('../src/utils/discord/blacklistUtils');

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
  const user = `xp-user-${Date.now()}`;
  const calls = [];
  const original = LevelDB.addXP;
  LevelDB.addXP = async (guildId, userId, gained) => {
    calls.push({ guildId, userId, gained });
    return { xp: gained, level: 1, previousLevel: 1 };
  };
  const message = { author: { id: user, bot: false }, guild: { id: 'g1' }, content: 'hello there' };
  try {
    const results = await Promise.all([XPService.addXP(message), XPService.addXP(message), XPService.addXP(message)]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(calls.length, 1);
    assert.equal(await XPService.addXP(message), null, 'still on cooldown');
  } finally {
    LevelDB.addXP = original;
  }
});

test('a blacklisted user gets one notice DM per hour', async () => {
  const sent = [];
  const user = { id: `bl-user-${Date.now()}`, bot: false, send: async (payload) => { sent.push(payload); } };
  assert.equal(await notifyBlacklistedUser(user, 'spam'), true);
  assert.equal(await notifyBlacklistedUser(user, 'spam'), false);
  assert.equal(sent.length, 1);
});
