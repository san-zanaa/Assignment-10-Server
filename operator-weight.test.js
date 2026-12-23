import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import mongoose from 'mongoose';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { requireOperator, requireAdmin, requireCustomer } from './customer-dashboard.js';
import { recordOperatorWeights, getOperatorRequest, listOperatorRequests, operatorWeightBodySchema } from './operator-requests.js';
import { getOperatorDashboard } from './operator-dashboard.js';
import { getAdminRequest } from './admin-requests.js';
import { getCustomerRequest } from './customer-requests.js';

test('weight schema requires positive numeric weights and unique snapshot indices', () => {
  const valid = (actualWeight) => operatorWeightBodySchema.safeParse({ weights: [{ categoryIndex: 0, actualWeight }] }).success;
  for (const weight of [0.01, 1, 1.25, 10000]) assert.equal(valid(weight), true);
  for (const weight of [0, -1, 10000.01, 0.001, 2.345, '3', '', null, NaN, Infinity]) assert.equal(valid(weight), false);
  for (const weights of [[], [{ categoryIndex: 0, actualWeight: 1 }, { categoryIndex: 0, actualWeight: 2 }], [{ categoryIndex: -1, actualWeight: 2 }], [{ categoryIndex: 10, actualWeight: 2 }]]) {
    assert.equal(operatorWeightBodySchema.safeParse({ weights }).success, false);
  }
});

test('assigned collected weights finalize once, preserve snapshots and appear in existing read APIs', async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...await exportJWK(publicKey), kid: 'weights-test', alg: 'EdDSA' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [jwk] }));
  const issuer = process.env.JWT_ISSUER || (process.env.BETTER_AUTH_URL || process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const token = (id, role) => new SignJWT({ role, sessionId: `session-${id}` })
    .setProtectedHeader({ alg: 'EdDSA', kid: jwk.kid }).setSubject(id).setIssuer(issuer)
    .setAudience(process.env.JWT_AUDIENCE || 'ecocycle-api').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const initial = {
    _id: 'test-request', requestNumber: 'ECO-WEIGHTS', customerId: 'customer-a', customer: { name: 'Fixture customer' },
    operator: { id: 'operator-a', name: 'Fixture operator' }, status: 'COLLECTED', paymentStatus: 'UNPAID', estimatedFee: 100,
    categories: [
      { categoryId: 'paper', categoryName: 'Paper', estimatedWeight: 5, unitPrice: 12.34, processingStatus: 'PENDING' },
      { categoryId: 'plastic', categoryName: 'Plastic', estimatedWeight: 4, unitPrice: 4.56, processingStatus: 'PENDING' },
    ],
    pickup: { address: 'Fixture pickup address' }, createdAt: new Date('2026-12-01T00:00:00Z'),
    collectionDate: new Date('2026-12-02T00:00:00Z'), statusHistory: [{ status: 'COLLECTED', at: new Date('2026-12-02T00:00:00Z') }],
  };
  let record = structuredClone(initial);
  const previousDb = mongoose.connection.db;
  const previousState = mongoose.connection.readyState;
  t.after(() => { mongoose.connection.db = previousDb; mongoose.connection.readyState = previousState; });
  let writes = 0;
  let changeBeforeWrite = false;

  function matches(filter) {
    return Object.entries(filter).every(([key, expected]) => {
      const actual = key.split('.').reduce((value, part) => value?.[part], record);
      if (expected === null) return actual == null;
      if (Array.isArray(expected)) return isDeepStrictEqual(actual, expected);
      if (expected && typeof expected === 'object') {
        if ('$in' in expected) return expected.$in.includes(actual);
        if ('$elemMatch' in expected) return false;
        return (!('$gte' in expected) || actual >= expected.$gte) && (!('$lt' in expected) || actual < expected.$lt);
      }
      return actual === expected;
    });
  }
  function cursor(records) {
    return { sort() { return this; }, skip() { return this; }, limit() { return this; }, async toArray() { return structuredClone(records); } };
  }
  const requests = {
    async findOne(filter) { return matches(filter) ? structuredClone(record) : null; },
    async findOneAndUpdate(filter, update, options) {
      assert.equal(filter.status, 'COLLECTED');
      assert.equal(filter.paymentStatus, 'UNPAID');
      assert.ok(Array.isArray(filter.categories));
      assert.equal(filter['operator.id'], 'operator-a');
      assert.equal(options.returnDocument, 'after');
      if (changeBeforeWrite) { record.categories[0].actualWeight = 3; changeBeforeWrite = false; }
      if (!matches(filter)) return null;
      for (const [key, value] of Object.entries(update.$set)) {
        if (/^categories\.\d+\.actualWeight$/.test(key)) record.categories[Number(key.split('.')[1])].actualWeight = value;
        else { assert.ok(['status', 'finalFee', 'updatedAt'].includes(key)); record[key] = value; }
      }
      assert.deepEqual(Object.keys(update.$push), ['statusHistory']);
      record.statusHistory.push(update.$push.statusHistory);
      writes++;
      return structuredClone(record);
    },
    countDocuments: async (filter) => Number(matches(filter)),
    find: (filter) => cursor(matches(filter) ? [record] : []),
    distinct: async () => record.categories.map(({ categoryName }) => categoryName),
    aggregate(pipeline) {
      if (!matches(pipeline[0].$match)) return cursor([]);
      return cursor([{ totalActualWeight: record.categories.reduce((sum, line) => sum + (line.actualWeight ?? 0), 0) }]);
    },
  };
  mongoose.connection.db = { collection(name) {
    if (name === 'collectionRequests') return requests;
    if (name === 'user') return { findOne: async ({ _id }) => ({ role: _id.$in[0].startsWith('customer') ? 'customer' : _id.$in[0].startsWith('admin') ? 'admin' : 'operator', active: _id.$in[0] !== 'operator-inactive' }) };
    if (name === 'session') return { findOne: async () => ({ _id: 'session' }) };
    assert.equal(name, 'payments'); return { find: () => cursor([]) };
  } };
  mongoose.connection.readyState = 1;
  const a = await token('operator-a', 'operator');
  const b = await token('operator-b', 'operator');
  const customer = await token('customer-a', 'customer');
  const admin = await token('admin-a', 'admin');
  const body = { weights: [{ categoryIndex: 0, actualWeight: 3.25 }, { categoryIndex: 1, actualWeight: 7.2 }] };
  async function invoke(handler, jwt, { requestNumber = 'ECO-WEIGHTS', query = {}, payload = body, middleware = requireOperator } = {}) {
    const req = { get: (name) => name === 'authorization' && jwt ? `Bearer ${jwt}` : undefined, params: { requestNumber }, query, body: payload };
    const res = { code: 200, status(code) { this.code = code; return this; }, set() { return this; }, json(data) { this.data = data; return this; } };
    await middleware(req, res, () => handler(req, res));
    return res;
  }
  const save = (jwt, options) => invoke(recordOperatorWeights, jwt, options);
  assert.equal((await save(null)).code, 401);
  assert.equal((await save(customer)).code, 403);
  assert.equal((await save(admin)).code, 403);
  assert.equal((await save(await token('operator-inactive', 'operator'))).code, 403);
  assert.equal((await save(b, { query: { operatorId: 'operator-a' } })).code, 404);
  assert.equal((await save(a, { requestNumber: 'UNKNOWN' })).code, 404);
  assert.equal((await save(a, { requestNumber: '$bad' })).code, 400);
  assert.equal((await save(a, { requestNumber: '' })).code, 400);
  for (const payload of [
    { weights: [body.weights[0]] }, { weights: [body.weights[0], { categoryIndex: 2, actualWeight: 7 }] },
    { ...body, operatorId: 'operator-b' }, { ...body, finalFee: 0 }, { ...body, paymentStatus: 'PAID' },
    { weights: [{ ...body.weights[0], unitPrice: 0 }, body.weights[1]] },
  ]) assert.equal((await save(a, { payload })).code, 400);
  for (const status of ['REQUESTED', 'APPROVED', 'SCHEDULED', 'AWAITING_PAYMENT', 'PAID', 'COMPLETED', 'REJECTED', 'CANCELLED']) {
    record.status = status; assert.equal((await save(a)).code, 409);
  }
  record.status = 'COLLECTED'; record.paymentStatus = 'PAID';
  assert.equal((await save(a)).code, 409);
  record.paymentStatus = 'UNPAID'; record.categories[0].actualWeight = 4;
  assert.equal((await save(a)).code, 409);
  record = structuredClone(initial); delete record.categories[0].unitPrice;
  assert.equal((await save(a)).code, 409);
  record = structuredClone(initial); record.finalFee = 1;
  assert.equal((await save(a)).code, 409);
  record = structuredClone(initial); changeBeforeWrite = true;
  assert.equal((await save(a)).code, 409);
  assert.equal(writes, 0);
  record = structuredClone(initial);
  assert.equal((await invoke(getOperatorRequest, a)).data.data.weightRecording.allowed, true);
  const results = await Promise.all([save(a), save(a)]);
  assert.deepEqual(results.map((result) => result.code).sort(), [200, 409]);
  assert.equal(writes, 1);
  assert.equal(record.status, 'AWAITING_PAYMENT');
  assert.equal(record.paymentStatus, 'UNPAID');
  assert.deepEqual(record.categories.map((category) => category.actualWeight), [3.25, 7.2]);
  assert.deepEqual(record.categories.map(({ actualWeight, ...category }) => category), initial.categories);
  assert.equal(record.estimatedFee, initial.estimatedFee);
  assert.equal(record.finalFee, 72.94);
  assert.deepEqual(record.statusHistory.at(-1), { previousStatus: 'COLLECTED', status: 'AWAITING_PAYMENT', at: record.updatedAt, actorId: 'operator-a' });
  assert.equal((await save(a)).code, 409);
  assert.equal(record.statusHistory.length, 2);

  const detail = (await invoke(getOperatorRequest, a)).data.data;
  assert.equal(detail.weightRecording.allowed, false);
  assert.equal(detail.categories[0].actualWeight, 3.25);
  assert.equal(detail.categories[0].unitPrice, undefined);
  const list = (await invoke(listOperatorRequests, a)).data.data;
  assert.equal(list.requests[0].categories[1].actualWeight, 7.2);
  const overview = (await invoke(getOperatorDashboard, a)).data.data;
  assert.equal(overview.recentRequests[0].categories[0].actualWeight, 3.25);
  assert.equal(overview.stats.totalActualWeightKg, 10.45);
  const customerView = (await invoke(getCustomerRequest, customer, { middleware: requireCustomer })).data.data;
  assert.equal(customerView.categories[1].actualWeight, 7.2);
  assert.equal(customerView.finalFee, 72.94);
  const adminView = (await invoke(getAdminRequest, admin, { middleware: requireAdmin })).data.data;
  assert.equal(adminView.categories[0].actualWeight, 3.25);
  assert.equal(adminView.finalFee, 72.94);

  // Older records with a partially saved weight keep that value unchanged.
  record = structuredClone(initial); record.categories[0].actualWeight = 3.25;
  assert.equal((await save(a)).code, 200);
  assert.deepEqual(record.categories.map((line) => line.actualWeight), [3.25, 7.2]);
});
