/**
 * One-off import of the old MongoDB AI data into PostgreSQL.
 * TEMPORARY: delete this file (and its startup hook) once production is migrated.
 *
 * The bot runs it once at startup, after the MariaDB copy (see startupMigrations.js). By hand:
 *   npm install --no-save mongodb
 *   MONGODB_URI=mongodb://.../luna node database/migrations/mongo-to-postgres.js [--dry-run] [--with-conversations]
 *
 * DATABASE_URL comes from .env as usual; missing tables are created first.
 * Encrypted fields are copied as-is, so keep the same LUNABY_ENCRYPTION_KEY.
 *
 * A user who already has memory in PostgreSQL (written after the switch away
 * from MongoDB, or copied from MariaDB) is merged, not overwritten: single
 * values already there win (they are newer), lists (memories, preferences) are
 * combined, and the message counter keeps the larger value. Running it again
 * changes nothing.
 *
 * Chat history expires after 12 hours, so it is skipped unless
 * --with-conversations is given; existing turns are left alone.
 */
const db = require('../../src/services/database/postgres/client');
const MemoryDB = require('../../src/services/database/postgres/MemoryDB');
const { MAX_CONVERSATION_AGE_MS } = require('../../src/config/constants');

const MAX_MEMORIES = 50;
const MAX_PREFERENCE_ITEMS = 20;

function isConfigured(env = process.env) {
  return Boolean(env.MONGODB_URI);
}

function loadMongo() {
  try {
    return require('mongodb');
  } catch {
    throw new Error('The mongodb package is not installed. Run: npm install --no-save mongodb');
  }
}

const toIso = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function toMemoryRow(doc) {
  const data = {
    personalInfo: isPlainObject(doc.personalInfo) ? doc.personalInfo : {},
    preferences: isPlainObject(doc.preferences) ? doc.preferences : {},
    memories: (Array.isArray(doc.memories) ? doc.memories : []).map((memory) => ({ ...memory, timestamp: toIso(memory.timestamp) })),
    currentContext: isPlainObject(doc.currentContext) ? doc.currentContext : {},
    privacy: isPlainObject(doc.privacy) ? doc.privacy : {},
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

/** Values from `newer` win; keys only in `older` are filled in. */
function fillMissing(newer = {}, older = {}) {
  const merged = { ...(isPlainObject(older) ? older : {}) };
  for (const [key, value] of Object.entries(isPlainObject(newer) ? newer : {})) {
    if (value !== null && value !== undefined && value !== '') merged[key] = value;
  }
  return merged;
}

/** Merge an imported (older) document into the one already stored (newer). */
function mergeMemoryData(current, imported) {
  const merged = { ...imported, ...current };
  merged.personalInfo = fillMissing(current.personalInfo, imported.personalInfo);
  merged.privacy = fillMissing(current.privacy, imported.privacy);
  merged.currentContext = fillMissing(current.currentContext, imported.currentContext);

  const preferences = { ...(imported.preferences || {}), ...(current.preferences || {}) };
  for (const list of new Set([...Object.keys(imported.preferences || {}), ...Object.keys(current.preferences || {})])) {
    const older = Array.isArray(imported.preferences?.[list]) ? imported.preferences[list] : [];
    const newer = Array.isArray(current.preferences?.[list]) ? current.preferences[list] : [];
    preferences[list] = [...new Set([...older, ...newer])].slice(-MAX_PREFERENCE_ITEMS);
  }
  merged.preferences = preferences;

  const byId = new Map();
  for (const memory of [...(imported.memories || []), ...(current.memories || [])]) {
    if (memory && memory.id) byId.set(memory.id, memory);
  }
  merged.memories = [...byId.values()]
    .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')))
    .slice(-MAX_MEMORIES);

  return merged;
}

async function importMemory(doc, dryRun) {
  const row = toMemoryRow(doc);
  const [existing] = await db.query(
    'SELECT data, total_messages, last_interaction FROM user_memories WHERE user_id = ?',
    [doc.userId]
  );
  if (dryRun) return existing ? 'merged' : 'inserted';

  if (!existing) {
    await MemoryDB.replace(doc.userId, row.data, row);
    return 'inserted';
  }

  const current = existing.data && typeof existing.data === 'object' ? existing.data : {};
  await MemoryDB.replace(doc.userId, mergeMemoryData(current, row.data), {
    totalMessages: Math.max(Number(existing.total_messages || 0), row.totalMessages),
    lastInteraction: Math.max(Number(existing.last_interaction || 0), Number(row.lastInteraction || 0)) || null,
  });
  return 'merged';
}

async function importConversations(mongoDb, dryRun) {
  const cursor = mongoDb.collection('conversations').find({
    userId: { $type: 'string' },
    role: { $in: ['user', 'assistant'] },
    timestamp: { $gte: Date.now() - MAX_CONVERSATION_AGE_MS },
  });

  let count = 0;
  for await (const turn of cursor) {
    if (typeof turn.content !== 'string' || !Number.isInteger(Number(turn.messageIndex))) continue;
    if (!dryRun) {
      await db.query(
        `INSERT INTO conversations (user_id, message_index, role, content, created_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        [turn.userId, Number(turn.messageIndex), turn.role, turn.content, Number(turn.timestamp) || Date.now()]
      );
    }
    count++;
  }
  return count;
}

/**
 * Import `user_memories` (and optionally recent chat history). Uses the shared
 * PostgreSQL client (connects it if needed, leaves it open).
 */
async function importMongoToPostgres({ dryRun = false, withConversations = false, log = console.log, env = process.env } = {}) {
  if (!isConfigured(env)) throw new Error('Set MONGODB_URI to the old MongoDB database.');

  const { MongoClient } = loadMongo();
  const mongo = new MongoClient(env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
  await mongo.connect();

  try {
    await db.ensureSchema();
    const mongoDb = mongo.db();
    const counts = { inserted: 0, merged: 0 };
    for await (const doc of mongoDb.collection('user_memories').find({ userId: { $type: 'string' } })) {
      counts[await importMemory(doc, dryRun)]++;
    }
    const verb = dryRun ? 'would import' : 'imported';
    log(`user_memories    ${verb} ${counts.inserted} new, ${dryRun ? 'would merge' : 'merged'} ${counts.merged} existing`);

    if (withConversations) {
      log(`conversations    ${verb} ${await importConversations(mongoDb, dryRun)} turns`);
    }
  } finally {
    await mongo.close().catch(() => { });
  }
}

module.exports = { importMongoToPostgres, isConfigured, mergeMemoryData };

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  const args = new Set(process.argv.slice(2));
  importMongoToPostgres({ dryRun: args.has('--dry-run'), withConversations: args.has('--with-conversations') })
    .then(() => db.close())
    .then(() => process.exit(0))
    .catch(async (error) => {
      console.error('Migration failed:', error.message);
      await db.close().catch(() => { });
      process.exit(1);
    });
}
