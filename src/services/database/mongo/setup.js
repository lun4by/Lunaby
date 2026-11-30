const mongo = require('./client');
const ConversationDB = require('./ConversationDB');
const logger = require('../../../utils/core/logger');
const { COLLECTIONS, CONVERSATION_CLEANUP_INTERVAL_MS } = require('../../../config/constants');

/** Collections and indexes the bot needs. createIndex is a no-op when the index exists. */
async function ensureIndexes() {
  const db = mongo.getDb();
  const conversations = db.collection(COLLECTIONS.CONVERSATIONS);

  // Rows written by very old versions have no usable key.
  await conversations.deleteMany({
    $or: [{ userId: null }, { messageIndex: null }, { userId: { $exists: false } }, { messageIndex: { $exists: false } }],
  });

  const indexes = await conversations.listIndexes().toArray().catch(() => []);
  for (const index of indexes) {
    const legacyIndex = index.name === 'conversationId_1'
      || (index.name === 'userId_1_messageIndex_1' && !index.unique);
    if (legacyIndex) await conversations.dropIndex(index.name).catch(() => { });
  }

  await conversations.createIndex({ userId: 1, messageIndex: 1 }, { unique: true });
  await conversations.createIndex({ timestamp: 1 });

  const memories = db.collection(COLLECTIONS.USER_MEMORIES);
  await memories.createIndex({ userId: 1 }, { unique: true });

  // conversation_meta is no longer used: age is read from each message's timestamp.
  await db.collection(COLLECTIONS.CONVERSATION_META).drop().catch(() => { });
  logger.info('mongodb', 'MongoDB collections ready');
}

let cleanupTimer = null;

async function initializeMongo() {
  await mongo.connect();
  await ensureIndexes();
  await ConversationDB.cleanupOld();

  if (!cleanupTimer) {
    cleanupTimer = setInterval(() => void ConversationDB.cleanupOld(), CONVERSATION_CLEANUP_INTERVAL_MS);
    cleanupTimer.unref?.();
  }
}

/** Owner-only: drop all chat history, then recreate indexes. Memories are kept. */
async function resetConversations() {
  await mongo.getDb().collection(COLLECTIONS.CONVERSATIONS).drop().catch(() => { });
  await ensureIndexes();
  logger.info('mongodb', 'Conversation history reset');
  return true;
}

module.exports = { initializeMongo, resetConversations, ensureIndexes };
