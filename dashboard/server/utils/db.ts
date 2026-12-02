import pg from 'pg'

const { Pool, types } = pg

// BIGINT (COUNT(*)) and NUMERIC (SUM) as numbers instead of strings.
types.setTypeParser(types.builtins.INT8, (value: string) => Number(value))
types.setTypeParser(types.builtins.NUMERIC, (value: string) => Number(value))

let pool: pg.Pool | null = null

function isLocalHost(host?: string) {
  return !host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('/')
}

/** Same rules as the bot: TLS on for remote hosts, DATABASE_SSL=false|true|strict overrides. */
function sslFor(connectionString: string, setting: string) {
  let host: string | undefined
  try {
    host = new URL(connectionString).hostname
  }
  catch {
    host = undefined
  }

  const value = setting.toLowerCase()
  if (value === 'false' || value === '0') return false
  if (value === 'strict') return { rejectUnauthorized: true }
  if (value === 'true' || !isLocalHost(host)) return { rejectUnauthorized: false }
  return false
}

export function getPool() {
  if (pool) {
    return pool
  }

  const config = useRuntimeConfig()
  // Read at run time too: runtimeConfig is fixed at build time, and Heroku can
  // rotate DATABASE_URL (credentials, maintenance) without a rebuild.
  const connectionString = String(process.env.DATABASE_URL || config.databaseUrl || '')
  const sslSetting = String(process.env.DATABASE_SSL || config.databaseSsl || '')

  pool = new Pool({
    connectionString: connectionString || undefined,
    ssl: sslFor(connectionString, sslSetting),
    max: 8,
    connectionTimeoutMillis: 10000,
  })
  pool.on('error', error => console.error('[dashboard] PostgreSQL idle client error:', error.message))

  return pool
}

/** `?` placeholders -> `$1, $2, ...`, skipping quoted strings and identifiers. */
function toPositional(sql: string) {
  let index = 0
  let out = ''
  let quote: string | null = null
  for (const char of sql) {
    if (quote) {
      if (char === quote) quote = null
    }
    else if (char === '\'' || char === '"') {
      quote = char
    }
    else if (char === '?') {
      out += `$${++index}`
      continue
    }
    out += char
  }
  return out
}

export async function dbQuery<T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const result = await getPool().query(toPositional(sql), params as any[])
  return result.rows as T[]
}
