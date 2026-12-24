import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { requireOperator } from './customer-dashboard.js';
import { getOperatorRequest } from './operator-requests.js';

test('operator detail enforces verified role, ownership, and minimal disclosure', async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...await exportJWK(publicKey), kid: 'detail-test', alg: 'EdDSA' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [jwk] }));
  const origin = (process.env.BETTER_AUTH_URL || process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const token = (id, role) => new SignJWT({ role, sessionId: `session-${id}` })
    .setProtectedHeader({ alg: 'EdDSA', kid: 'detail-test' })
    .setSubject(id).setIssuer(process.env.JWT_ISSUER || origin)
    .setAudience(process.env.JWT_AUDIENCE || 'ecocycle-api')
    .setIssuedAt().setExpirationTime('5m').sign(privateKey);

  const record = {
    _id: 'request-a', requestNumber: 'ECO-DETAIL', status: 'SCHEDULED',
    customer: { name: 'Fixture customer', email: 'private@example.test' },
    pickup: { contactName: 'Fixture contact', phone: '+880 1700-000000', instructions: 'At the gate' },
    categories: [{ categoryName: 'Paper', estimatedWeight: 4, unitPrice: 200 }],
    operator: { id: 'operator-a', name: 'Fixture operator', email: 'private-operator@example.test' },
    createdAt: new Date('2026-12-22T10:00:00Z'),
    statusHistory: [
      { status: 'SCHEDULED', at: new Date('2026-12-24T10:00:00Z'), actorId: 'private' },
      { status: 'APPROVED', at: new Date('2026-12-23T10:00:00Z') },
      { status: 'REQUESTED', at: new Date(NaN) },
    ],
  };
  const sparse = { _id: 'request-b', requestNumber: 'ECO-SPARSE', status: 'APPROVED', operator: { id: 'operator-a' } };
  const previousDb = mongoose.connection.db;
  const previousState = mongoose.connection.readyState;
  t.after(() => { mongoose.connection.db = previousDb; mongoose.connection.readyState = previousState; });
  let requestQueries = 0;
  mongoose.connection.db = {
    collection(name) {
      return {
        async findOne(query, options) {
          if (name === 'user') return { role: 'operator', active: query._id.$in[0] !== 'inactive' };
          if (name === 'session') return { _id: 'session' };
          assert.equal(name, 'collectionRequests');
          requestQueries++;
          assert.equal(typeof query['operator.id'], 'string');
          assert.equal(options.projection['customer.name'], 1);
          assert.equal(options.projection['customer.email'], undefined);
          assert.equal(options.projection.customer, undefined);
          assert.equal(options.projection['operator.email'], undefined);
          return [record, sparse].find((item) => item.requestNumber === query.requestNumber && item.operator.id === query['operator.id']) ?? null;
        },
      };
    },
  };
  mongoose.connection.readyState = 1;

  async function detail(jwt, requestNumber, operatorId = 'operator-a') {
    const req = { get: (name) => name === 'authorization' && jwt ? `Bearer ${jwt}` : undefined, params: { requestNumber }, query: { operatorId } };
    const res = { code: 200, headers: {}, status(code) { this.code = code; return this; }, set(name, value) { this.headers[name] = value; return this; }, json(body) { this.body = body; return this; } };
    await requireOperator(req, res, () => getOperatorRequest(req, res));
    return res;
  }

  const ownerToken = await token('operator-a', 'operator');
  const own = await detail(ownerToken, 'ECO-DETAIL', 'operator-b');
  assert.equal(own.code, 200);
  assert.equal(own.headers['Cache-Control'], 'private, no-store');
  assert.equal(own.body.data.customer.name, 'Fixture customer');
  assert.equal(own.body.data.pickup.contactName, 'Fixture contact');
  assert.equal(own.body.data.pickup.instructions, 'At the gate');
  assert.deepEqual(own.body.data.timeline.map((event) => event.status), ['REQUESTED', 'APPROVED', 'SCHEDULED']);
  assert.equal(own.body.data.customer.email, undefined);
  assert.equal(own.body.data.operator.email, undefined);
  assert.equal(own.body.data.categories[0].unitPrice, undefined);
  assert.equal(own.body.data.timeline[2].actorId, undefined);
  assert.equal((await detail(await token('operator-b', 'operator'), 'ECO-DETAIL')).code, 404);
  assert.equal((await detail(ownerToken, 'ECO-MISSING')).code, 404);
  const missing = await detail(ownerToken, 'ECO-SPARSE');
  assert.equal(missing.code, 200);
  assert.equal(missing.body.data.customer.phone, '');
  assert.deepEqual(missing.body.data.categories, []);
  assert.deepEqual(missing.body.data.timeline, []);
  const queriesBeforeDenied = requestQueries;
  assert.equal((await detail(null, 'ECO-DETAIL')).code, 401);
  assert.equal((await detail('invalid', 'ECO-DETAIL')).code, 401);
  assert.equal((await detail(await token('customer-a', 'customer'), 'ECO-DETAIL')).code, 403);
  assert.equal((await detail(await token('admin-a', 'admin'), 'ECO-DETAIL')).code, 403);
  assert.equal((await detail(await token('inactive', 'operator'), 'ECO-DETAIL')).code, 403);
  assert.equal((await detail(ownerToken, '$bad')).code, 400);
  assert.equal((await detail(ownerToken, undefined)).code, 400);
  assert.equal(requestQueries, queriesBeforeDenied);
});
