const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const net = require('node:net');

const { CooldownStore, MemoryCooldowns } = require('../src/services/system/CooldownStore');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Client node-redis giả: nhiều store có thể dùng chung một Map `backend` như các shard chung một Redis. */
function fakeRedisFactory(backend, state = {}) {
  return () => ({
    get isReady() { return state.ready ?? true; },
    handlers: {},
    on(event, handler) { this.handlers[event] = handler; return this; },
    async connect() {},
    async quit() {},
    async set(key, value, { NX, PX }) {
      if (state.failCommands) throw new Error('boom');
      const now = Date.now();
      const current = backend.get(key);
      if (NX && current && current > now) return null;
      backend.set(key, now + PX);
      return 'OK';
    },
    async pTTL(key) {
      if (state.failCommands) throw new Error('boom');
      const until = backend.get(key);
      return until === undefined ? -2 : Math.max(until - Date.now(), -2);
    },
  });
}

async function storeWith(factory, options = {}) {
  const store = new CooldownStore({ url: 'redis://fake', createRedisClient: factory, ...options });
  await store.init();
  return store;
}

test('MemoryCooldowns: acquire holds the key until it expires', () => {
  const memory = new MemoryCooldowns();
  assert.equal(memory.acquire('k', 1000, 0), true);
  assert.equal(memory.acquire('k', 1000, 500), false);
  assert.equal(memory.ttl('k', 500), 500);
  assert.equal(memory.ttl('k', 1000), 0);
  assert.equal(memory.acquire('k', 1000, 1000), true);
});

test('MemoryCooldowns: never grows past maxEntries and keeps live cooldowns longest', () => {
  const memory = new MemoryCooldowns({ maxEntries: 3 });
  memory.set('expired', 10, 0);
  memory.set('a', 1000, 0);
  memory.set('b', 1000, 0);
  memory.set('c', 1000, 100);
  assert.deepEqual([...memory.entries.keys()].sort(), ['a', 'b', 'c']);
  memory.set('d', 1000, 100);
  assert.equal(memory.entries.size, 3);
  assert.equal(memory.entries.has('a'), false);
});

test('without REDIS_URL the store works in memory and init does nothing', async () => {
  const store = new CooldownStore({ url: '' });
  try {
    assert.equal(await store.init(), false);
    assert.equal(store.shared, false);
    assert.equal(await store.acquire('x', 1000), true);
    assert.equal(await store.acquire('x', 1000), false);
    assert.ok((await store.ttl('x')) > 0);
    await store.set('y', 1000);
    assert.ok((await store.ttl('y')) > 0);
    assert.equal(await store.ttl('free'), 0);
  } finally {
    await store.close();
  }
});

test('two stores on one Redis behave like two shards: one cooldown for both', async () => {
  const backend = new Map();
  const shardA = await storeWith(fakeRedisFactory(backend), { keyPrefix: 'test:' });
  const shardB = await storeWith(fakeRedisFactory(backend), { keyPrefix: 'test:' });
  try {
    assert.equal(shardA.shared, true);
    assert.equal(await shardA.acquire('xp:42', 1000), true);
    assert.equal(await shardB.acquire('xp:42', 1000), false, 'shard B sees the cooldown shard A started');

    await shardA.set('cd:42:ping', 5000);
    const remaining = await shardB.ttl('cd:42:ping');
    assert.ok(remaining > 4000 && remaining <= 5000);

    assert.deepEqual([...backend.keys()].sort(), ['test:cd:42:ping', 'test:xp:42'], 'keys carry the prefix');
  } finally {
    await shardA.close();
    await shardB.close();
  }
});

test('Redis errors fall back to memory instead of failing the command', async () => {
  const store = await storeWith(fakeRedisFactory(new Map(), { failCommands: true }));
  try {
    assert.equal(await store.acquire('k', 1000), true);
    assert.equal(await store.acquire('k', 1000), false, 'memory fallback still enforces the cooldown');
    assert.ok((await store.ttl('k')) > 0);
    await store.set('s', 1000);
    assert.ok((await store.ttl('s')) > 0);
  } finally {
    await store.close();
  }
});

test('a Redis that is not connected yet is skipped', async () => {
  const backend = new Map();
  const store = await storeWith(fakeRedisFactory(backend, { ready: false }));
  try {
    assert.equal(store.shared, false);
    assert.equal(await store.acquire('k', 1000), true);
    assert.equal(backend.size, 0, 'nothing is sent to a disconnected client');
  } finally {
    await store.close();
  }
});

test('active local cooldowns survive backend transitions (memory <-> Redis)', async () => {
  const backend = new Map();
  const state = { ready: false, failCommands: false };
  const store = await storeWith(fakeRedisFactory(backend, state), { keyPrefix: 'tr:' });
  try {
    // Khởi tạo cooldown trong bộ nhớ khi Redis chưa sẵn sàng.
    assert.equal(await store.acquire('dm:1', 200), true);
    await store.set('cd:1:ping', 200);

    // Redis kết nối sau đó: cooldown cục bộ chưa hết hạn vẫn phải giữ hiệu lực.
    state.ready = true;
    assert.equal(store.shared, true);
    assert.equal(await store.acquire('dm:1', 200), false);
    assert.ok((await store.ttl('cd:1:ping')) > 0);

    // Cooldown khởi tạo qua Redis vẫn phải được giữ khi Redis mất kết nối.
    assert.equal(await store.acquire('xp:1', 200), true);
    state.ready = false;
    assert.equal(await store.acquire('xp:1', 200), false);
    assert.ok((await store.ttl('xp:1')) > 0);

    // Hết hạn thì được phép lấy khóa lại bình thường.
    await sleep(230);
    state.ready = true;
    assert.equal(await store.acquire('dm:1', 200), true);
    assert.equal(await store.acquire('xp:1', 200), true);
  } finally {
    await store.close();
  }
});

function hasRedisServer() {
  try {
    execFileSync('redis-server', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function waitForPort(port) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const open = await new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); });
      socket.on('error', () => resolve(false));
    });
    if (open) return;
    await sleep(100);
  }
  throw new Error('redis-server did not start');
}

function hasRedisPackage() {
  try {
    require.resolve('redis');
    return true;
  } catch {
    return false;
  }
}

test('real Redis: cooldowns are shared, expire on time, and survive a Redis restart gracefully', {
  skip: (!hasRedisServer() && 'redis-server not installed') || (!hasRedisPackage() && 'redis package not installed'),
}, async () => {
  const port = await freePort();
  const url = `redis://127.0.0.1:${port}`;
  const startRedis = () => spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  const redis = startRedis();
  await waitForPort(port);

  const shardA = new CooldownStore({ url, keyPrefix: 'itest:' });
  const shardB = new CooldownStore({ url, keyPrefix: 'itest:' });
  try {
    assert.equal(await shardA.init(), true);
    assert.equal(await shardB.init(), true);

    assert.equal(await shardA.acquire('xp:1', 300), true);
    assert.equal(await shardB.acquire('xp:1', 300), false, 'second shard is refused');
    assert.ok((await shardB.ttl('xp:1')) > 0);

    const claims = await Promise.all([
      shardA.acquire('race', 1000), shardB.acquire('race', 1000),
      shardA.acquire('race', 1000), shardB.acquire('race', 1000),
    ]);
    assert.equal(claims.filter(Boolean).length, 1);

    await sleep(350);
    assert.equal(await shardB.ttl('xp:1'), 0, 'expired in Redis');
    assert.equal(await shardB.acquire('xp:1', 300), true);

    redis.kill();
    await sleep(300);
    assert.equal(await shardA.acquire('during-outage', 1000), true);
    assert.equal(await shardA.acquire('during-outage', 1000), false);
  } finally {
    await shardA.close();
    await shardB.close();
    redis.kill();
  }
});
