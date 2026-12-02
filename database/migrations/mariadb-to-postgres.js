/**
 * One-off copy of every Lunaby table from the old MariaDB database to PostgreSQL.
 *
 *   npm install --no-save mariadb
 *   MARIADB_HOST=... MARIADB_PORT=3306 MARIADB_USER=... MARIADB_PASSWORD=... MARIADB_DATABASE=lunaby \
 *   DATABASE_URL=postgres://... node database/migrations/mariadb-to-postgres.js [--dry-run] [--truncate]
 *
 * Missing PostgreSQL tables are created from the schema first. Rows keep their
 * ids; rows whose key already exists in PostgreSQL are skipped, so the script
 * can be run again after a partial run. --truncate empties the PostgreSQL
 * tables first for a clean copy. Stop the bot while it runs, or rows written
 * meanwhile may be missed.
 *
 * Dates are read with the MariaDB session in UTC (MARIADB_TIMEZONE, default
 * +00:00): the bot ran on Heroku in UTC, so DATETIME values hold UTC wall time.
 * Encrypted AI memory is copied as-is: keep the same LUNABY_ENCRYPTION_KEY.
 */
require('dotenv').config();

const db = require('../../src/services/database/postgres/client');
const { REQUIRED_TABLES } = require('../../src/services/database/postgres/client');

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const truncate = args.has('--truncate');
const BATCH_SIZE = 500;
/** Tables with an identity `id`: their sequence must start after the copied ids. */
const IDENTITY_TABLES = ['mod_warnings', 'mod_logs', 'command_toggles', 'system_notices'];

function loadMariadb() {
  try {
    return require('mariadb');
  } catch {
    console.error('The mariadb package is not installed. Run: npm install --no-save mariadb');
    process.exit(1);
  }
}

function toJsonText(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && !Buffer.isBuffer(value)) return JSON.stringify(value);
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
  try {
    JSON.parse(text);
    return text;
  } catch {
    return null; // the column default applies
  }
}

/** MariaDB value -> value PostgreSQL accepts for a column of `dataType`. */
function convert(value, dataType) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') value = Number(value);

  switch (dataType) {
    case 'boolean':
      return typeof value === 'boolean' ? value : Boolean(Number(value));
    case 'jsonb':
    case 'json':
      return toJsonText(value);
    case 'integer':
    case 'bigint':
    case 'smallint':
      return Number(value);
    default:
      return Buffer.isBuffer(value) ? value.toString('utf8') : value;
  }
}

async function postgresColumns(table) {
  const rows = await db.query(
    `SELECT column_name, data_type FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = ?`,
    [table]
  );
  return new Map(rows.map((row) => [row.column_name, row.data_type]));
}

async function insertBatch(table, columns, types, rows) {
  if (!rows.length || dryRun) return 0;
  const params = [];
  const tuples = rows.map((row) => {
    const placeholders = columns.map((column) => {
      params.push(convert(row[column], types.get(column)));
      return '?';
    });
    return `(${placeholders.join(', ')})`;
  });

  // OVERRIDING SYSTEM VALUE is harmless on tables without an identity column.
  const result = await db.query(
    `INSERT INTO ${table} (${columns.join(', ')}) OVERRIDING SYSTEM VALUE
     VALUES ${tuples.join(', ')} ON CONFLICT DO NOTHING`,
    params
  );
  return result.affectedRows;
}

async function copyTable(maria, table) {
  const [{ present }] = await maria.query(
    'SELECT COUNT(*) AS present FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    [table]
  );
  if (!Number(present)) return { table, skipped: 'not in MariaDB' };

  const types = await postgresColumns(table);
  const [first] = await maria.query(`SELECT * FROM ${table} LIMIT 1`);
  const sourceColumns = first ? Object.keys(first) : [];
  const columns = sourceColumns.filter((column) => types.has(column));
  const dropped = sourceColumns.filter((column) => !types.has(column));

  let read = 0;
  let inserted = 0;
  let batch = [];
  const stream = maria.queryStream(`SELECT * FROM ${table}`);
  for await (const row of stream) {
    read++;
    batch.push(row);
    if (batch.length >= BATCH_SIZE) {
      inserted += await insertBatch(table, columns, types, batch);
      batch = [];
    }
  }
  inserted += await insertBatch(table, columns, types, batch);

  return { table, read, inserted, dropped };
}

async function resetIdentity(table) {
  await db.query(
    `SELECT setval(pg_get_serial_sequence('${table}', 'id'), GREATEST(COALESCE(MAX(id), 0), 1), MAX(id) IS NOT NULL)
     FROM ${table}`
  );
}

async function main() {
  if (!process.env.MARIADB_HOST || !process.env.MARIADB_DATABASE) {
    console.error('Set MARIADB_HOST, MARIADB_USER, MARIADB_PASSWORD and MARIADB_DATABASE for the old database.');
    process.exit(1);
  }

  const mariadb = loadMariadb();
  const maria = await mariadb.createConnection({
    host: process.env.MARIADB_HOST,
    port: parseInt(process.env.MARIADB_PORT || '3306', 10),
    user: process.env.MARIADB_USER || 'root',
    password: process.env.MARIADB_PASSWORD || '',
    database: process.env.MARIADB_DATABASE,
    charset: 'utf8mb4',
    timezone: process.env.MARIADB_TIMEZONE || '+00:00',
    bigIntAsNumber: true,
  });

  await db.connect();
  try {
    await db.ensureSchema();

    if (truncate && !dryRun) {
      await db.query(`TRUNCATE ${REQUIRED_TABLES.join(', ')} RESTART IDENTITY`);
      console.log('Emptied the PostgreSQL tables');
    }

    let failed = false;
    for (const table of REQUIRED_TABLES) {
      try {
        const result = await copyTable(maria, table);
        if (result.skipped) {
          console.log(`${table.padEnd(16)} skipped (${result.skipped})`);
          continue;
        }
        const note = result.dropped.length ? ` (columns not in PostgreSQL, ignored: ${result.dropped.join(', ')})` : '';
        const action = dryRun ? 'would copy' : `copied ${result.inserted},`;
        console.log(`${table.padEnd(16)} read ${result.read}, ${action} ${dryRun ? '' : `skipped ${result.read - result.inserted} existing`}${note}`);
      } catch (error) {
        failed = true;
        console.error(`${table.padEnd(16)} FAILED: ${error.message}`);
      }
    }

    if (!dryRun) {
      for (const table of IDENTITY_TABLES) await resetIdentity(table);
    }
    if (failed) process.exitCode = 1;
  } finally {
    await maria.end();
    await db.close();
  }
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch((error) => {
    console.error('Migration failed:', error);
    process.exit(1);
  });
