const test = require('node:test');
const assert = require('node:assert/strict');
const MaintenanceService = require('../src/services/system/MaintenanceService');
const {
  MENTION_REACTION,
  isBotMentioned,
  reactToBotMention,
} = require('../src/handlers/messageHandler');

const originalShouldBlockUser = MaintenanceService.shouldBlockUser;
test.beforeEach(() => {
  MaintenanceService.shouldBlockUser = async () => null;
});
test.afterEach(() => {
  MaintenanceService.shouldBlockUser = originalShouldBlockUser;
});

function createMessage({
  botAuthor = false,
  everyone = false,
  mentionedUserIds = [],
  mentionedRoleIds = [],
  botRoleIds = [],
  canAddReactions = true,
  reactImpl,
} = {}) {
  const reactions = [];
  const botRoles = new Map(botRoleIds.map((id) => [id, { id }]));
  const me = { id: 'bot-1', roles: { cache: botRoles } };

  return {
    reactions,
    author: { bot: botAuthor },
    channelId: 'chan-1',
    guild: { members: { me } },
    channel: {
      permissionsFor: () => ({ has: () => canAddReactions }),
    },
    mentions: {
      everyone,
      users: new Map(mentionedUserIds.map((id) => [id, { id }])),
      roles: new Map(mentionedRoleIds.map((id) => [id, { id }])),
    },
    react: reactImpl || (async (emoji) => { reactions.push(emoji); }),
  };
}

const client = { user: { id: 'bot-1' } };

test('isBotMentioned detects direct bot mention, @here/@everyone, and bot role mention', () => {
  assert.equal(isBotMentioned(createMessage({ mentionedUserIds: ['bot-1'] }), client), true);
  assert.equal(isBotMentioned(createMessage({ everyone: true }), client), true);
  assert.equal(
    isBotMentioned(createMessage({ mentionedRoleIds: ['role-bot'], botRoleIds: ['role-bot'] }), client),
    true
  );

  // Unrelated user or unrelated role should not trigger
  assert.equal(isBotMentioned(createMessage({ mentionedUserIds: ['user-2'] }), client), false);
  assert.equal(
    isBotMentioned(createMessage({ mentionedRoleIds: ['role-other'], botRoleIds: ['role-bot'] }), client),
    false
  );
  assert.equal(isBotMentioned(createMessage(), client), false);
});

test('reactToBotMention adds 👀 when bot is mentioned via bot, everyone/here, or role', async () => {
  const direct = createMessage({ mentionedUserIds: ['bot-1'] });
  assert.equal(await reactToBotMention(direct, client), true);
  assert.deepEqual(direct.reactions, [MENTION_REACTION]);

  const everyone = createMessage({ everyone: true });
  assert.equal(await reactToBotMention(everyone, client), true);
  assert.deepEqual(everyone.reactions, [MENTION_REACTION]);

  const role = createMessage({ mentionedRoleIds: ['role-bot'], botRoleIds: ['role-bot'] });
  assert.equal(await reactToBotMention(role, client), true);
  assert.deepEqual(role.reactions, [MENTION_REACTION]);
});

test('reactToBotMention skips bot authors, missing AddReactions permission, and swallows react errors', async () => {
  const fromBot = createMessage({ botAuthor: true, everyone: true });
  assert.equal(await reactToBotMention(fromBot, client), false);
  assert.deepEqual(fromBot.reactions, []);

  const noPerm = createMessage({ mentionedUserIds: ['bot-1'], canAddReactions: false });
  assert.equal(await reactToBotMention(noPerm, client), false);
  assert.deepEqual(noPerm.reactions, []);

  const failing = createMessage({
    mentionedUserIds: ['bot-1'],
    reactImpl: async () => { throw new Error('Unknown Message'); },
  });
  assert.equal(await reactToBotMention(failing, client), false);
});
