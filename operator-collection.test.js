import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { requireOperator, requireCustomer, customerDashboard } from './customer-dashboard.js';
import { collectOperatorRequest, getOperatorRequest, listOperatorRequests, operatorRequestStatuses } from './operator-requests.js';
import { getOperatorSchedule } from './operator-schedule.js';
import { getOperatorDashboard } from './operator-dashboard.js';
import { getCustomerRequest, listCustomerRequests } from './customer-requests.js';

test('collection update authorizes actors, persists one transition, and updates request read models', async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...await exportJWK(publicKey), kid: 'collection-test', alg: 'EdDSA' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [jwk] }));
  const issuer = process.env.JWT_ISSUER || (process.env.BETTER_AUTH_URL || process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const token = (id, role) => new SignJWT({ role, sessionId: `session-${id}` })
    .setProtectedHeader({ alg: 'EdDSA', kid: jwk.kid }).setSubject(id).setIssuer(issuer)
    .setAudience(process.env.JWT_AUDIENCE || 'ecocycle-api').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const scheduledDate = '2027-01-15';
  const record = {
    _id: 'test-request', requestNumber: 'ECO-COLLECT', customerId: 'customer-a',
    customer: { name: 'Fixture customer' }, operator: { id: 'operator-a', name: 'Fixture operator' },
    status: 'SCHEDULED', paymentStatus: 'UNPAID', estimatedFee: 50,
    categories: [{ categoryName: 'Paper', estimatedWeight: 5, unitPrice: 10 }],
    pickup: { address: 'Fixture pickup address', scheduledDate, scheduledTime: '10:00', scheduledAt: new Date(`${scheduledDate}T10:00:00+06:00`) },
    createdAt: new Date('2026-12-01T00:00:00Z'), statusHistory: [{ status: 'SCHEDULED', at: new Date('2026-12-02T00:00:00Z') }],
  };
  const before = structuredClone(record);
  const previousDb = mongoose.connection.db;
  const previousState = mongoose.connection.readyState;
  t.after(() => { mongoose.connection.db = previousDb; mongoose.connection.readyState = previousState; });

  function matches(filter) {
    return Object.entries(filter).every(([key, expected]) => {
      const actual = key.split('.').reduce((value, part) => value?.[part], record);
      if (expected && typeof expected === 'object') {
        if ('$ne' in expected) return actual !== expected.$ne;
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
  let writes = 0;
  const requests = {
    async findOne(filter) { return matches(filter) ? structuredClone(record) : null; },
    async findOneAndUpdate(filter, update, options) {
      assert.deepEqual(Object.keys(filter).sort(), ['isDemo', 'operator.id', 'requestNumber', 'status']);
      assert.deepEqual(filter.isDemo, { $ne: true });
      assert.equal(filter.status, 'SCHEDULED');
      assert.equal(options.returnDocument, 'after');
      if (!matches(filter)) return null;
      assert.deepEqual(Object.keys(update.$set).sort(), ['collectionDate', 'status', 'updatedAt']);
      assert.deepEqual(Object.keys(update.$push), ['statusHistory']);
      Object.assign(record, update.$set);
      record.statusHistory.push(update.$push.statusHistory);
      writes++;
      return structuredClone(record);
    },
    countDocuments: async (filter) => Number(matches(filter)),
    find: (filter) => cursor(matches(filter) ? [record] : []),
    distinct: async () => record.categories.map(({ categoryName }) => categoryName),
    aggregate(pipeline) {
      if (!matches(pipeline[0].$match)) return cursor([]);
      if (pipeline[1].$facet) {
        return cursor([{ counts: [{ total: 1, collected: Number(record.status === 'COLLECTED') }], requests: [record], impact: [] }]);
      }
      if (pipeline[1].$group) return cursor([{ _id: record.status, count: 1 }]);
      return cursor([]);
    },
  };
  mongoose.connection.db = {
    collection(name) {
      if (name === 'collectionRequests') return requests;
      if (name === 'user') return { findOne: async ({ _id }) => ({ role: _id.$in[0].startsWith('customer') ? 'customer' : 'operator', active: _id.$in[0] !== 'operator-inactive' }), find: () => ({ toArray: async () => [] }) };
      if (name === 'session') return { findOne: async () => ({ _id: 'session' }) };
      if (name === 'notifications') return { createIndexes: async () => [], bulkWrite: async () => ({ upsertedCount: 1 }) };
      assert.equal(name, 'payments');
      return { find: () => cursor([]), aggregate: () => cursor([]) };
    },
  };
  mongoose.connection.readyState = 1;

  async function invoke(handler, jwt, { requestNumber = 'ECO-COLLECT', query = {}, body = {}, customer = false } = {}) {
    const req = { get: (name) => name === 'authorization' && jwt ? `Bearer ${jwt}` : undefined, params: { requestNumber }, query, body };
    const res = { code: 200, status(code) { this.code = code; return this; }, set() { return this; }, json(data) { this.data = data; return this; } };
    await (customer ? requireCustomer : requireOperator)(req, res, () => handler(req, res));
    return res;
  }
  const a = await token('operator-a', 'operator');
  const b = await token('operator-b', 'operator');
  const customer = await token('customer-a', 'customer');
  const collect = (jwt, options) => invoke(collectOperatorRequest, jwt, options);
  assert.equal((await collect(null)).code, 401);
  assert.equal((await collect('bad-token')).code, 401);
  assert.equal((await collect(customer)).code, 403);
  assert.equal((await collect(await token('operator-inactive', 'operator'))).code, 403);
  assert.equal((await collect(b, { query: { operatorId: 'operator-a' } })).code, 404);
  assert.equal((await collect(a, { requestNumber: 'MISSING' })).code, 404);
  assert.equal((await collect(a, { requestNumber: '' })).code, 400);
  assert.equal((await collect(a, { requestNumber: '$invalid' })).code, 400);
  for (const body of [{ status: 'PAID' }, { paymentStatus: 'PAID' }, { operatorId: 'operator-b' }, { finalFee: 0 }, { reason: 'Failed pickup' }, { customer: {} }]) {
    assert.equal((await collect(a, { body })).code, 400);
  }
  for (const status of operatorRequestStatuses.filter((status) => status !== 'SCHEDULED')) {
    record.status = status;
    assert.equal((await collect(a)).code, 409, status);
  }
  record.status = 'SCHEDULED';
  assert.equal(writes, 0);
  const results = await Promise.all([collect(a), collect(a)]);
  assert.deepEqual(results.map((result) => result.code).sort(), [200, 409]);
  assert.equal(writes, 1);
  assert.equal(record.status, 'COLLECTED');
  assert.equal(record.statusHistory.length, 2);
  const event = record.statusHistory.at(-1);
  assert.deepEqual(event, { previousStatus: 'SCHEDULED', status: 'COLLECTED', at: record.collectionDate, actorId: 'operator-a' });
  assert.equal(record.updatedAt.getTime(), event.at.getTime());
  assert.deepEqual({ ...record, status: before.status, statusHistory: before.statusHistory, collectionDate: undefined, updatedAt: undefined }, { ...before, collectionDate: undefined, updatedAt: undefined });
  assert.equal((await collect(a)).code, 409);
  assert.equal(record.statusHistory.length, 2);

  const detail = await invoke(getOperatorRequest, a);
  assert.equal(detail.data.data.status, 'COLLECTED');
  assert.equal(detail.data.data.timeline.at(-1).previousStatus, 'SCHEDULED');
  assert.equal(detail.data.data.timeline.at(-1).actorId, undefined);
  const list = await invoke(listOperatorRequests, a);
  assert.equal(list.data.data.requests[0].status, 'COLLECTED');
  assert.equal(list.data.data.stats.scheduledPickups, 0);
  assert.equal(list.data.data.stats.collectedRequests, 1);
  const schedule = await invoke(getOperatorSchedule, a, { query: { from: scheduledDate, to: scheduledDate, upcomingDate: scheduledDate } });
  assert.equal(schedule.data.data.events[0].status, 'COLLECTED');
  assert.equal(schedule.data.data.upcoming.length, 0);
  const overview = await invoke(getOperatorDashboard, a);
  assert.equal(overview.data.data.recentRequests[0].status, 'COLLECTED');
  assert.equal(overview.data.data.stats.scheduledPickups, 0);
  const customerDetail = await invoke(getCustomerRequest, customer, { customer: true });
  assert.equal(customerDetail.data.data.status, 'COLLECTED');
  assert.equal(customerDetail.data.data.paymentStatus, 'UNPAID');
  assert.equal(customerDetail.data.data.timeline.at(-1).status, 'COLLECTED');
  assert.equal(customerDetail.data.data.canCancel, false);
  const customerList = await invoke(listCustomerRequests, customer, { customer: true });
  assert.equal(customerList.data.data.requests[0].status, 'COLLECTED');
  const dashboard = await invoke(customerDashboard, customer, { customer: true });
  assert.equal(dashboard.data.data.requests[0].status, 'COLLECTED');
});
