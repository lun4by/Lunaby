import { readFileSync } from 'node:fs'
import pg from 'pg'

const { Pool, types } = pg

// Trả về kiểu number cho BIGINT (COUNT(*)) và NUMERIC (SUM) thay vì string.
types.setTypeParser(types.builtins.INT8, (value: string) => Number(value))
types.setTypeParser(types.builtins.NUMERIC, (value: string) => Number(value))

let pool: pg.Pool | null = null

function isLocalHost(host?: string) {
  return !host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('/')
}

function readCa(value: string) {
  const text = value.trim()
  if (!text) return undefined
  if (text.includes('-----BEGIN')) return text.replace(/\\n/g, '\n')
  return readFileSync(text, 'utf8')
}

/** Bỏ các tham số ssl khỏi URL để pg không ghi đè option `ssl` (và CA). */
function stripSslParams(connectionString: string) {
  try {
    const url = new URL(connectionString)
    for (const key of [...url.searchParams.keys()]) {
      if (key.startsWith('ssl') || key === 'uselibpqcompat') url.searchParams.delete(key)
    }
    return url.toString()
  }
  catch {
    return connectionString
  }
}

/** Bật TLS cho host remote; cho phép ghi đè qua DATABASE_SSL và DATABASE_SSL_CA. */
function sslFor(connectionString: string, setting: string, caValue: string) {
  let host: string | undefined
  try {
    host = new URL(connectionString).hostname
  }
  catch {
    host = undefined
  }

  const value = setting.toLowerCase()
  if (value === 'false' || value === '0') return false
  const ca = readCa(caValue)
  if (ca) return { rejectUnauthorized: true, ca }
  if (value === 'strict') return { rejectUnauthorized: true }
  if (value === 'true' || !isLocalHost(host)) return { rejectUnauthorized: false }
  return false
}

export function getPool() {
  if (pool) {
    return pool
  }

  const config = useRuntimeConfig()
  // Đọc thêm từ process.env lúc runtime vì runtimeConfig cố định lúc build và Heroku có thể đổi DATABASE_URL.
  const connectionString = stripSslParams(String(process.env.DATABASE_URL || config.databaseUrl || ''))
  const sslSetting = String(process.env.DATABASE_SSL || config.databaseSsl || '')
  const sslCa = String(process.env.DATABASE_SSL_CA || config.databaseSslCa || '')

  pool = new Pool({
    connectionString: connectionString || undefined,
    ssl: sslFor(connectionString, sslSetting, sslCa),
    max: 8,
    connectionTimeoutMillis: 10000,
  })
  pool.on('error', error => console.error('[dashboard] PostgreSQL idle client error:', error.message))

  return pool
}

/** Đổi placeholder `?` thành `$1, $2, ...`, bỏ qua chuỗi trong dấu nháy. */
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
