const fs = require('fs');
const path = require('path');
const { Pool, types } = require('pg');
const logger = require('../../../utils/core/logger');

const SCHEMA_SQL_PATH = 'database/schema/postgres_schema.sql';
const SCHEMA_SQL_FILE = path.join(__dirname, '../../../..', SCHEMA_SQL_PATH);

// Parse BIGINT (timestamps, COUNT(*)) và NUMERIC (SUM) thành number thay vì string.
types.setTypeParser(types.builtins.INT8, (value) => Number(value));
types.setTypeParser(types.builtins.NUMERIC, (value) => Number(value));

/** Các mã lỗi có thể retry toàn bộ transaction. */
const RETRYABLE_TRANSACTION_CODES = new Set(['40P01', '40001']);

/** Toàn bộ bảng bot sử dụng, kiểm tra một lần khi khởi động. */
const REQUIRED_TABLES = [
  'user_blacklist', 'guild_blacklist',
  'user_prefixes', 'server_prefixes',
  'user_roles', 'user_quotas', 'user_consents',
  'user_profiles', 'user_economy', 'user_levels',
  'guild_settings', 'command_toggles', 'bot_settings',
  'mod_settings', 'mod_warnings', 'mod_logs',
  'lvoice_config', 'lvoice_active', 'system_notices',
  'conversations', 'user_memories',
  'chats', 'messages', 'conversation_summaries',
  'memory_items', 'memory_sources', 'memory_tombstones', 'memory_jobs',
];

/**
 * Chuyển placeholder `?` -> `$1, $2, ...`, bỏ qua phần nằm trong chuỗi hoặc identifier.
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
 * Trả về rows dạng array kèm thuộc tính `affectedRows` để giữ tương thích query API.
 */
async function run(target, sql, params = []) {
  const result = await target.query(toPositional(sql), params);
  const rows = Array.isArray(result.rows) ? result.rows : [];
  rows.affectedRows = Number(result.rowCount || 0);
  return rows;
}

/** Bọc một connection trong transaction với cùng API query. */
function wrapConnection(client) {
  return {
    query: (sql, params) => run(client, sql, params),
    /** Chạy cùng một câu SQL cho từng bộ tham số theo thứ tự. */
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
 * DATABASE_SSL_CA: chứng chỉ CA của server dạng PEM text hoặc đường dẫn file .pem để xác thực chứng chỉ.
 */
function readCa(value) {
  if (!value) return undefined;
  const text = String(value).trim();
  if (text.includes('-----BEGIN')) return text.replace(/\\n/g, '\n');
  return fs.readFileSync(text, 'utf8');
}

/**
 * Tùy chọn TLS từ DATABASE_SSL / DATABASE_SSL_CA, trả về null nếu dùng mặc định theo host.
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
 * Xóa sslmode khỏi URL để pg không ghi đè option `ssl` (như bỏ qua CA tùy chỉnh).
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
 * Cấu hình pool từ DATABASE_URL hoặc các biến PG*.
 * Bật TLS cho remote host (mặc định rejectUnauthorized: false cho managed provider như Heroku);
 * hỗ trợ DATABASE_SSL=false|strict và DATABASE_SSL_CA.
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
    // Tránh crash process nếu một idle client bị mất kết nối.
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

  /** Query ở mức pool: pool tự mượn và trả connection. */
  async query(sql, params = []) {
    const pool = this.pool || await this.connect();
    return run(pool, sql, params);
  }

  /**
   * Chạy `work(conn)` trong một transaction trên cùng connection.
   * Tự commit khi thành công, rollback khi có lỗi, và retry nếu gặp deadlock hoặc serialization failure.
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
   * Đảm bảo toàn bộ bảng cần thiết đều tồn tại. Nếu thiếu bảng, chạy lại toàn bộ file schema
   * (các câu lệnh đều idempotent nên không ảnh hưởng dữ liệu hiện có).
   */
  async ensureSchema(tables = REQUIRED_TABLES) {
    const missing = await this.missingTables(tables);

    if (missing.length) {
      try {
        // Gửi dạng simple query không tham số để các câu lệnh trong file chạy tuần tự.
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
