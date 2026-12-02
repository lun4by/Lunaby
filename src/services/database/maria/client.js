const mariadb = require('mariadb');
const logger = require('../../../utils/core/logger');

const SCHEMA_SQL_PATH = 'database/schema/mariadb_schema.sql';

/** Every table the bot reads or writes. Checked once at startup. */
const REQUIRED_TABLES = [
  'user_blacklist', 'guild_blacklist',
  'user_prefixes', 'server_prefixes',
  'user_roles', 'user_quotas', 'user_consents',
  'user_profiles', 'user_economy', 'user_levels',
  'guild_settings', 'command_toggles', 'bot_settings',
  'mod_settings', 'mod_warnings', 'mod_logs',
  'lvoice_config', 'lvoice_active', 'system_notices',
  'conversations', 'user_memories',
];

class MariaClient {
  constructor() {
    this.pool = null;
  }

  async connect() {
    if (this.pool) return this.pool;

    const pool = mariadb.createPool({
      host: process.env.MARIADB_HOST || 'localhost',
      port: parseInt(process.env.MARIADB_PORT || '3306', 10),
      user: process.env.MARIADB_USER || 'root',
      password: process.env.MARIADB_PASSWORD || '',
      database: process.env.MARIADB_DATABASE || 'lunaby',
      connectionLimit: parseInt(process.env.MARIADB_POOL_SIZE || '10', 10),
      acquireTimeout: 10000,
      connectTimeout: 10000,
      charset: 'utf8mb4',
      // BIGINT columns (timestamps) come back as numbers instead of BigInt.
      bigIntAsNumber: true,
      insertIdAsNumber: true,
    });

    try {
      const conn = await pool.getConnection();
      conn.release();
    } catch (error) {
      await pool.end().catch(() => { });
      throw error;
    }

    this.pool = pool;
    logger.info('mariadb', 'Connected to MariaDB');
    return pool;
  }

  /** Pool-level query: the pool takes and releases a connection itself. */
  async query(sql, params = []) {
    const pool = this.pool || await this.connect();
    return pool.query(sql, params);
  }

  /**
   * Run `work(conn)` inside a transaction on one connection.
   * Commits when it resolves, rolls back when it throws. A deadlock picked by
   * InnoDB is retried a few times, since `work` is rolled back as a whole.
   */
  async transaction(work, { retries = 3 } = {}) {
    const pool = this.pool || await this.connect();

    for (let attempt = 1; ; attempt++) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const result = await work(conn);
        await conn.commit();
        return result;
      } catch (error) {
        await conn.rollback().catch(() => { });
        if (error?.code === 'ER_LOCK_DEADLOCK' && attempt < retries) {
          logger.warn('mariadb', `Deadlock, retrying transaction (attempt ${attempt + 1}/${retries})`);
          continue;
        }
        throw error;
      } finally {
        conn.release();
      }
    }
  }

  /** Fail fast with a clear message when the schema has not been imported. */
  async ensureSchema(tables = REQUIRED_TABLES) {
    const rows = await this.query(
      'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
    );
    const existing = new Set(rows.map((row) => row.name));
    const missing = tables.filter((table) => !existing.has(table));

    if (missing.length) {
      throw new Error(`Missing MariaDB tables: ${missing.join(', ')}. Import schema first: ${SCHEMA_SQL_PATH}`);
    }
    logger.info('mariadb', `Schema validated (${tables.length} tables)`);
  }

  async close() {
    if (!this.pool) return;
    await this.pool.end();
    this.pool = null;
    logger.info('mariadb', 'Connection pool closed');
  }
}

module.exports = new MariaClient();
module.exports.REQUIRED_TABLES = REQUIRED_TABLES;
