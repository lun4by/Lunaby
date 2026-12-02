const fs = require('fs');
const path = require('path');
const { Pool, types } = require('pg');
const logger = require('../../../utils/core/logger');

const SCHEMA_SQL_PATH = 'database/schema/postgres_schema.sql';
const SCHEMA_SQL_FILE = path.join(__dirname, '../../../..', SCHEMA_SQL_PATH);

// BIGINT (timestamps, COUNT(*)) and NUMERIC (SUM) come back as numbers instead of strings.
types.setTypeParser(types.builtins.INT8, (value) => Number(value));
types.setTypeParser(types.builtins.NUMERIC, (value) => Number(value));

/** Error codes worth running a whole transaction again for. */
const RETRYABLE_TRANSACTION_CODES = new Set(['40P01', '40001']); // deadlock_detected, serialization_failure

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

/**
 * `?` placeholders -> `$1, $2, ...`. Skips quoted strings and identifiers so a
 * literal '?' is left alone. The repositories never use the jsonb `?` operator.
 */
function toPositional(sql) {
  let index = 0;
  let out = '';
  let quote = null;
  for (const char of sql) {
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '?') {
      out += `$${++index}`;
      continue;
    }
    out += char;
  }
  return out;
}

/**
 * Rows as an array (like the old MariaDB driver), with the affected row count
 * on it, so `const [row] = await query(...)` and `result.affectedRows` both work.
 */
async function run(target, sql, params = []) {
  const result = await target.query(toPositional(sql), params);
  const rows = Array.isArray(result.rows) ? result.rows : [];
  rows.affectedRows = Number(result.rowCount || 0);
  return rows;
}

/** One transaction connection with the same query API. */
function wrapConnection(client) {
  return {
    query: (sql, params) => run(client, sql, params),
    /** The same statement for each parameter list, in order. */
    async batch(sql, paramSets) {
      let affectedRows = 0;
      for (const params of paramSets) {
        affectedRows += (await run(client, sql, params)).affectedRows;
      }
      return { affectedRows };
    },
  };
}

function isLocalHost(host) {
  return !host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('/');
}

/**
 * DATABASE_SSL_CA: the server's CA certificate, as PEM text (\\n escapes are
 * fine, for config vars) or a path to a .pem file. With it the certificate is
 * verified against that CA (e.g. Aiven's project CA).
 */
function readCa(value) {
  if (!value) return undefined;
  const text = String(value).trim();
  if (text.includes('-----BEGIN')) return text.replace(/\\n/g, '\n');
  return fs.readFileSync(text, 'utf8');
}

/**
 * TLS options from DATABASE_SSL / DATABASE_SSL_CA, or null when they don't
 * decide it (then: on for remote hosts, off for local ones).
 */
function sslFromSettings(setting, caValue) {
  const value = String(setting || '').toLowerCase();
  if (value === 'false' || value === '0') return false;
  const ca = readCa(caValue);
  if (ca) return { rejectUnauthorized: true, ca };
  if (value === 'strict') return { rejectUnauthorized: true };
  if (value === 'true') return { rejectUnauthorized: false };
  return null;
}

/**
 * Drop sslmode & co. from the URL: pg lets them replace the `ssl` option
 * (sslmode=require from Aiven would discard the CA), so TLS is set only here.
 */
function stripSslParams(connectionString) {
  if (!connectionString) return connectionString;
  try {
    const url = new URL(connectionString);
    for (const key of [...url.searchParams.keys()]) {
      if (key.startsWith('ssl') || key === 'uselibpqcompat') url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return connectionString;
  }
}

/**
 * DATABASE_URL (set by Heroku Postgres) or the standard PG* variables.
 * TLS is on for remote hosts; managed providers like Heroku use certificates
 * Node does not trust by default, hence rejectUnauthorized: false.
 * DATABASE_SSL=false turns TLS off, DATABASE_SSL=strict verifies the certificate,
 * DATABASE_SSL_CA verifies it against the given CA.
 */
function poolConfig() {
  const connectionString = stripSslParams(process.env.DATABASE_URL || undefined);
  let host = process.env.PGHOST;
  if (connectionString) {
    try {
      host = new URL(connectionString).hostname;
    } catch {
      host = undefined;
    }
  }

  let ssl = sslFromSettings(process.env.DATABASE_SSL, process.env.DATABASE_SSL_CA);
  if (ssl === null) ssl = isLocalHost(host) ? false : { rejectUnauthorized: false };

  return {
    connectionString,
    ssl,
    max: parseInt(process.env.DATABASE_POOL_SIZE || '10', 10),
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
  };
}

class PostgresClient {
  constructor() {
    this.pool = null;
  }

  async connect() {
    if (this.pool) return this.pool;

    const pool = new Pool(poolConfig());
    // An idle client losing its connection must not crash the process.
    pool.on('error', (error) => logger.error('postgres', 'Idle client error:', error.message));

    try {
      const client = await pool.connect();
      client.release();
    } catch (error) {
      await pool.end().catch(() => { });
      throw error;
    }

    this.pool = pool;
    logger.info('postgres', 'Connected to PostgreSQL');
    return pool;
  }

  /** Pool-level query: the pool takes and releases a connection itself. */
  async query(sql, params = []) {
    const pool = this.pool || await this.connect();
    return run(pool, sql, params);
  }

  /**
   * Run `work(conn)` inside a transaction on one connection.
   * Commits when it resolves, rolls back when it throws. A deadlock or
   * serialization failure is retried a few times, since `work` is rolled back
   * as a whole.
   */
  async transaction(work, { retries = 3 } = {}) {
    const pool = this.pool || await this.connect();

    for (let attempt = 1; ; attempt++) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await work(wrapConnection(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => { });
        if (RETRYABLE_TRANSACTION_CODES.has(error?.code) && attempt < retries) {
          logger.warn('postgres', `Transaction conflict (${error.code}), retrying (attempt ${attempt + 1}/${retries})`);
          continue;
        }
        throw error;
      } finally {
        client.release();
      }
    }
  }

  async missingTables(tables) {
    const rows = await this.query(
      'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()'
    );
    const existing = new Set(rows.map((row) => row.name));
    return tables.filter((table) => !existing.has(table));
  }

  /**
   * Make sure every table the bot uses exists. When one is missing the whole
   * schema file is run: every statement in it is idempotent, so existing
   * tables and data are untouched. Throws when a table is still missing after
   * that (not in the schema, or the user lacks the CREATE privilege).
   */
  async ensureSchema(tables = REQUIRED_TABLES) {
    const missing = await this.missingTables(tables);

    if (missing.length) {
      try {
        // No parameters: sent as a simple query, so the file's statements run in order.
        const pool = this.pool || await this.connect();
        await pool.query(fs.readFileSync(SCHEMA_SQL_FILE, 'utf8'));
      } catch (error) {
        logger.error('postgres', `Could not apply ${SCHEMA_SQL_PATH}: ${error.message}`);
      }

      const stillMissing = await this.missingTables(tables);
      const created = missing.filter((table) => !stillMissing.includes(table));
      if (created.length) logger.info('postgres', `Created missing tables: ${created.join(', ')}`);
      if (stillMissing.length) {
        throw new Error(`Missing PostgreSQL tables: ${stillMissing.join(', ')}. Apply schema first: ${SCHEMA_SQL_PATH}`);
      }
    }
    logger.info('postgres', `Schema validated (${tables.length} tables)`);
  }

  async close() {
    if (!this.pool) return;
    await this.pool.end();
    this.pool = null;
    logger.info('postgres', 'Connection pool closed');
  }
}

module.exports = new PostgresClient();
module.exports.REQUIRED_TABLES = REQUIRED_TABLES;
module.exports.toPositional = toPositional;
module.exports.poolConfig = poolConfig;
