import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createDatabaseAccess, responseStatus } from './database-access.js';

test('concurrent cold requests share one attempt even when their deadline expires', async () => {
  const connection = {};
  let attempts = 0;
  const pending = Promise.withResolvers();
  const db = createDatabaseAccess({ connection, waitMs: 15, connect() {
    attempts++;
    return pending.promise;
  } });
  assert.deepEqual(await Promise.all([db.available(), db.available()]), [false, false]);
  const retry = db.available();
  Object.assign(connection, { db: {}, readyState: 1 });
  pending.resolve();
  assert.equal(await retry, true);
  assert.equal(await db.available(), true);
  connection.readyState = 0;
  assert.equal(await db.available(), false);
  connection.readyState = 1;
  assert.equal(await db.available(), true);
  assert.equal(attempts, 1);
});

test('failed attempts are cleared and retries respect the cooldown', async () => {
  let time = 0;
  let calls = 0;
  const connection = {};
  const db = createDatabaseAccess({ connection, now: () => time, async connect() {
    if (++calls === 1) throw new Error();
    Object.assign(connection, { db: {}, readyState: 1 });
  } });
  assert.equal(await db.available(), false);
  assert.equal(await db.available(), false);
  time += 5000;
  assert.equal(await db.available(), true);
  assert.equal(calls, 2);
  assert.equal(responseStatus(new TypeError()), 500);
  assert.equal(responseStatus({ name: 'MongoNetworkError' }), 503);
});

test('Express gates database requests while keeping health, preflight and auth independent', async t => {
  Object.assign(process.env, {
    NODE_ENV: 'test', VERCEL: '1', CLIENT_URL: 'https://client.invalid',
    MONGODB_URI: '', MONGODB_URL: '', STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '',
  });
  const { default: app } = await import('./index.js');
  const { default: mongoose } = await import('mongoose');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const get = (path, options) => fetch('http://127.0.0.1:' + server.address().port + path, options);
  assert.equal((await get('/api/health')).status, 200);
  assert.equal((await get('/api/admin/analytics')).status, 401);
  const preflight = await get('/api/public/categories', { method: 'OPTIONS', headers: { Origin: process.env.CLIENT_URL } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), process.env.CLIENT_URL);
  assert.equal((await get('/api/ready')).status, 503);
  const failed = await get('/api/public/categories');
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).message, 'Database unavailable');
  let rows = [];
  const conn = mongoose.connection;
  Object.defineProperty(conn, 'readyState', { configurable: true, value: 1 });
  conn.db = { collection: () => ({ find: () => ({ sort: () => ({ toArray: async () => rows }) }) }) };
  assert.equal((await get('/api/ready')).status, 200);
  assert.equal((await get('/api/ready/payments')).status, 503);
  assert.deepEqual(await (await get('/api/public/categories')).json(), { success: true, data: [] });
  rows = [{ _id: 1, name: 'Paper', pricePerKg: 3, description: null, active: true }];
  assert.deepEqual((await (await get('/api/public/categories')).json()).data,
    [{ id: '1', name: 'Paper', pricePerKg: 3, description: '', isDemo: false }]);
});

test('a resumed runtime waits for the existing driver heartbeat without opening a second client', async () => {
  const connection = { db: {}, readyState: 1 };
  let attempts = 0;
  const db = createDatabaseAccess({ connection, waitMs: 500, connect() { attempts++; } });
  assert.equal(await db.available(), true);
  connection.readyState = 0;
  const requests = [db.available(), db.available()];
  setTimeout(() => { connection.readyState = 1; }, 20);
  assert.deepEqual(await Promise.all(requests), [true, true]);
  assert.equal(attempts, 0);
});
