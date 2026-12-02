const test = require('node:test');
const assert = require('node:assert/strict');
const { toPositional, poolConfig } = require('../src/services/database/postgres/client');

test('toPositional numbers placeholders and skips quoted text', () => {
  assert.equal(toPositional('SELECT * FROM t WHERE a = ? AND b = ?'), 'SELECT * FROM t WHERE a = $1 AND b = $2');
  assert.equal(
    toPositional(`SELECT 'why?' AS "q?", x FROM t WHERE y = ? AND z = 'it''s ?'`),
    `SELECT 'why?' AS "q?", x FROM t WHERE y = $1 AND z = 'it''s ?'`
  );
  assert.equal(toPositional('SELECT 1'), 'SELECT 1');
});

test('poolConfig turns TLS on for remote hosts only, DATABASE_SSL overrides', (t) => {
  const saved = { url: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL };
  t.after(() => {
    for (const [key, value] of [['DATABASE_URL', saved.url], ['DATABASE_SSL', saved.ssl]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.DATABASE_SSL;

  process.env.DATABASE_URL = 'postgres://u:p@localhost:5432/db';
  assert.equal(poolConfig().ssl, false);

  process.env.DATABASE_URL = 'postgres://u:p@ec2-1-2-3-4.compute-1.amazonaws.com:5432/db';
  assert.deepEqual(poolConfig().ssl, { rejectUnauthorized: false });

  process.env.DATABASE_SSL = 'strict';
  assert.deepEqual(poolConfig().ssl, { rejectUnauthorized: true });

  process.env.DATABASE_SSL = 'false';
  assert.equal(poolConfig().ssl, false);
});

test('DATABASE_SSL_CA verifies against that CA and sslmode in the URL cannot override it', (t) => {
  const keys = ['DATABASE_URL', 'DATABASE_SSL', 'DATABASE_SSL_CA'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  delete process.env.DATABASE_SSL;

  const pem = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----';
  process.env.DATABASE_URL = 'postgres://u:p@pg-x.aivencloud.com:26432/lunaby?sslmode=require';
  process.env.DATABASE_SSL_CA = pem.replace(/\n/g, '\\n'); // as a one-line config var
  const config = poolConfig();
  assert.deepEqual(config.ssl, { rejectUnauthorized: true, ca: pem });
  assert.equal(config.connectionString, 'postgres://u:p@pg-x.aivencloud.com:26432/lunaby');

  const file = require('path').join(require('os').tmpdir(), `lunaby-ca-${process.pid}.pem`);
  require('fs').writeFileSync(file, pem);
  t.after(() => require('fs').rmSync(file, { force: true }));
  process.env.DATABASE_SSL_CA = file;
  assert.equal(poolConfig().ssl.ca, pem);

  process.env.DATABASE_SSL = 'false';
  assert.equal(poolConfig().ssl, false);
});
