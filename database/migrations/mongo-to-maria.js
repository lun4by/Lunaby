/**
 * One-off import of the old MongoDB AI data into MariaDB.
 *
 *   npm install --no-save mongodb
 *   MONGODB_URI=mongodb://.../luna node database/migrations/mongo-to-maria.js [--dry-run] [--with-conversations]
 *
 * MARIADB_* come from .env as usual and the schema must already be imported.
 * Copies `user_memories` as-is: encrypted fields stay encrypted, so keep the same
 * LUNABY_ENCRYPTION_KEY. Chat history expires after 12 hours, so it is skipped
 * unless --with-conversations is given. Safe to run more than once: memories are
 * overwritten, conversation turns that already exist are left alone.
 */
require('dotenv').config();

const maria = require('../../src/services/database/maria/client');
const MemoryDB = require('../../src/services/database/maria/MemoryDB');
const { MAX_CONVERSATION_AGE_MS } = require('../../src/config/constants');

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const withConversations = args.has('--with-conversations');

function loadMongo() {
  try {
    return require('mongodb');
  } catch {
    console.error('The mongodb package is not installed. Run: npm install --no-save mongodb');
    process.exit(1);
  }
}

const toIso = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

function toMemoryRow(doc) {
  const data = {
    personalInfo: doc.personalInfo || {},
    preferences: doc.preferences || {},
    memories: (doc.memories || []).map((memory) => ({ ...memory, timestamp: toIso(memory.timestamp) })),
    currentContext: doc.currentContext || {},
    privacy: doc.privacy || {},
  };
  const lastUpdated = toIso(doc.lastUpdated);
  if (lastUpdated) data.lastUpdated = lastUpdated;

  const lastInteraction = doc.interactionStats?.lastInteraction ? new Date(doc.interactionStats.lastInteraction).getTime() : null;
  return {
    data,
    totalMessages: Math.max(0, Math.trunc(Number(doc.interactionStats?.totalMessages) || 0)),
    lastInteraction: Number.isFinite(lastInteraction) ? lastInteraction : null,
  };
}

async function importMemories(db) {
  let count = 0;
  for await (const doc of db.collection('user_memories').find({ userId: { $type: 'string' } })) {
    const { data, totalMessages, lastInteraction } = toMemoryRow(doc);
    if (!dryRun) await MemoryDB.replace(doc.userId, data, { totalMessages, lastInteraction });
    count++;
  }
  return count;
}

async function importConversations(db) {
  const cursor = db.collection('conversations').find({
    userId: { $type: 'string' },
    role: { $in: ['user', 'assistant'] },
    timestamp: { $gte: Date.now() - MAX_CONVERSATION_AGE_MS },
  });

  let count = 0;
  for await (const turn of cursor) {
    if (typeof turn.content !== 'string' || !Number.isInteger(Number(turn.messageIndex))) continue;
    if (!dryRun) {
      await maria.query(
        `INSERT IGNORE INTO conversations (user_id, message_index, role, content, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [turn.userId, Number(turn.messageIndex), turn.role, turn.content, Number(turn.timestamp) || Date.now()]
      );
    }
    count++;
  }
  return count;
}

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('Set MONGODB_URI to the old MongoDB database.');
    process.exit(1);
  }

  const { MongoClient } = loadMongo();
  const mongo = new MongoClient(uri);
  await mongo.connect();
  await maria.connect();

  try {
    await maria.ensureSchema(['user_memories', 'conversations']);
    const db = mongo.db();
    const memories = await importMemories(db);
    console.log(`${dryRun ? '[dry run] would import' : 'Imported'} ${memories} user_memories documents`);

    if (withConversations) {
      const turns = await importConversations(db);
      console.log(`${dryRun ? '[dry run] would import' : 'Imported'} ${turns} conversation turns`);
    }
  } finally {
    await mongo.close();
    await maria.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('Migration failed:', error);
    process.exit(1);
  });
