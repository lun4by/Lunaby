/**
 * TEMPORARY: runs the one-off data migrations once, at bot startup, before any
 * shard starts. Remove this folder, its call in shard.js and the `mariadb` /
 * `mongodb` optionalDependencies once production is on PostgreSQL.
 *
 * Each migration runs only when its source is configured (MARIADB_HOST +
 * MARIADB_DATABASE, MONGODB_URI) and only until it has succeeded once: success
 * is recorded in bot_settings, so a restart never copies old data over newer
 * rows again. A failed migration is retried at the next start, and the ones
 * after it wait until it has succeeded. Set
 * STARTUP_MIGRATIONS=false to skip them all.
 */
const db = require('../../src/services/database/postgres/client');
const logger = require('../../src/utils/core/logger');
const mariadbMigration = require('./mariadb-to-postgres');
const mongoMigration = require('./mongo-to-postgres');

/** Session advisory lock: only one process migrates at a time. */
const MIGRATION_LOCK_KEY = 7302;

/** In order: MariaDB first (all tables), then MongoDB memories merged into what is there. */
const MIGRATIONS = [
  {
    key: 'migration_mariadb_to_postgres',
    name: 'MariaDB -> PostgreSQL',
    isConfigured: mariadbMigration.isConfigured,
    run: (log, env) => mariadbMigration.migrateMariadbToPostgres({ log, env }),
  },
  {
    key: 'migration_mongo_to_postgres',
    name: 'MongoDB memories -> PostgreSQL',
    isConfigured: mongoMigration.isConfigured,
    run: (log, env) => mongoMigration.importMongoToPostgres({ log, env }),
  },
];

async function isDone(key) {
  const [row] = await db.query('SELECT setting_value FROM bot_settings WHERE setting_key = ?', [key]);
  return Boolean(row?.setting_value);
}

async function markDone(key) {
  await db.query(
    `INSERT INTO bot_settings (setting_key, setting_value, updated_by) VALUES (?, ?, 'migration')
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_by = EXCLUDED.updated_by`,
    [key, new Date().toISOString()]
  );
}

/**
 * Run pending migrations. Never throws: a failure is logged and the bot starts
 * anyway, and the migration is tried again at the next start.
 * Returns { ran: [...names], failed: [...names] }.
 */
async function runStartupMigrations({ env = process.env, migrations = MIGRATIONS } = {}) {
  const summary = { ran: [], failed: [] };
  if (String(env.STARTUP_MIGRATIONS || '').toLowerCase() === 'false') return summary;

  const pending = migrations.filter((migration) => migration.isConfigured(env));
  if (!pending.length) return summary;

  let lockClient = null;
  try {
    await db.connect();
    await db.ensureSchema();

    lockClient = await db.pool.connect();
    await lockClient.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);

    for (const migration of pending) {
      if (await isDone(migration.key)) continue;

      logger.info('migration', `Running ${migration.name}...`);
      const startedAt = Date.now();
      try {
        await migration.run((line) => logger.info('migration', line), env);
        await markDone(migration.key);
        summary.ran.push(migration.name);
        logger.info('migration', `${migration.name} done in ${Math.round((Date.now() - startedAt) / 1000)}s`);
      } catch (error) {
        summary.failed.push(migration.name);
        logger.error('migration', `${migration.name} failed, will retry at next start: ${error.message}`);
        // Later migrations build on this one (Mongo merges into what MariaDB copied): wait for it.
        break;
      }
    }
  } catch (error) {
    summary.failed.push('setup');
    logger.error('migration', `Startup migrations skipped: ${error.message}`);
  } finally {
    if (lockClient) {
      await lockClient.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => { });
      lockClient.release();
    }
    // This process (the shard manager) does not use the database otherwise.
    await db.close().catch(() => { });
  }
  return summary;
}

module.exports = { runStartupMigrations, MIGRATIONS };
