import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import mongoose from 'mongoose';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { requireOperator, requireAdmin, requireCustomer } from './customer-dashboard.js';
import { recordOperatorRecycling, getOperatorRequest, listOperatorRequests, operatorRecyclingBodySchema } from './operator-requests.js';
import { getOperatorDashboard } from './operator-dashboard.js';
import { getAdminRequest } from './admin-requests.js';
import { getAdminRecyclingRecord, summarizeAdminRecycling } from './admin-recycling.js';
import { getCustomerRecyclingImpact } from './customer-recycling-impact.js';
import { balanced } from './recycling-rules.js';

test('recycling schema accepts zero and decimal splits and rejects invalid values', () => {
  const valid = (weight) => operatorRecyclingBodySchema.safeParse({ categoryIndex: 0, recyclableWeight: weight, nonRecyclableWeight: 0 }).success;
  for (const weight of [0, 0.01, 0.1 + 0.2, 10000]) assert.equal(valid(weight), true);
  for (const weight of [-1, 0.001, 10000.01, '3', null, NaN, Infinity]) assert.equal(valid(weight), false);
  assert.equal(balanced({ actualWeight: 0.3, recyclableWeight: 0.1, nonRecyclableWeight: 0.2, processingStatus: 'PROCESSED' }), true);
});

test('paid assigned categories process once and only fully balanced requests complete', async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...await exportJWK(publicKey), kid: 'recycling-test', alg: 'EdDSA' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [jwk] }));
  const issuer = process.env.JWT_ISSUER || (process.env.BETTER_AUTH_URL || process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const token = (id, role) => new SignJWT({ role, sessionId: `session-${id}` }).setProtectedHeader({ alg: 'EdDSA', kid: jwk.kid }).setSubject(id).setIssuer(issuer).setAudience(process.env.JWT_AUDIENCE || 'ecocycle-api').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const initial = {
    _id: 'fixture', requestNumber: 'ECO-RECYCLE', customerId: 'customer-a', customer: { name: 'Fixture customer' },
    operator: { id: 'operator-a', name: 'Fixture operator' }, status: 'PAID', paymentStatus: 'PAID', finalFee: 100,
    categories: [
      { categoryName: 'Paper', estimatedWeight: 1, actualWeight: 0.3, unitPrice: 4, processingStatus: 'PENDING' },
      { categoryName: 'Plastic', estimatedWeight: 5, actualWeight: 4, unitPrice: 20, processingStatus: 'PENDING' },
    ], pickup: { address: 'Fixture address' }, createdAt: new Date('2026-12-01T00:00:00Z'),
    statusHistory: [{ status: 'COLLECTED', at: new Date('2026-12-02T00:00:00Z') }, { status: 'PAID', at: new Date('2026-12-03T00:00:00Z') }],
  };
  let record = structuredClone(initial);
  const previousDb = mongoose.connection.db, previousState = mongoose.connection.readyState;
  t.after(() => { mongoose.connection.db = previousDb; mongoose.connection.readyState = previousState; });
  let writes = 0;
  function matches(filter) {
    return Object.entries(filter).every(([key, expected]) => {
      const actual = key.split('.').reduce((value, part) => value?.[part], record);
      if (Array.isArray(expected)) return isDeepStrictEqual(actual, expected);
      if (expected && typeof expected === 'object') {
        if ('$in' in expected) return expected.$in.includes(actual);
        if ('$elemMatch' in expected) return false;
        return (!('$gte' in expected) || actual >= expected.$gte) && (!('$lt' in expected) || actual < expected.$lt);
      }
      return actual === expected;
    });
  }
  function cursor(records) { return { sort() { return this; }, skip() { return this; }, limit() { return this; }, async toArray() { return structuredClone(records); } }; }
  function categoryRecords() { return record.categories.map((category, categoryIndex) => ({ ...record, ...category, categoryIndex, collectionDate: record.statusHistory[0].at })); }
  const requests = {
    async findOne(filter) { return matches(filter) ? structuredClone(record) : null; },
    async findOneAndUpdate(filter, update, options) {
      assert.equal(filter.status, 'PAID'); assert.equal(filter.paymentStatus, 'PAID'); assert.equal(filter['operator.id'], 'operator-a'); assert.ok(Array.isArray(filter.categories)); assert.equal(options.returnDocument, 'after');
      if (!matches(filter)) return null;
      for (const [key, value] of Object.entries(update.$set)) {
        const categoryKey = key.match(/^categories\.(\d+)\.(recyclableWeight|nonRecyclableWeight|processingStatus|processedAt|processedBy)$/);
        if (categoryKey) record.categories[Number(categoryKey[1])][categoryKey[2]] = value;
        else { assert.ok(['status', 'updatedAt'].includes(key)); record[key] = value; }
      }
      if (update.$push) record.statusHistory.push(update.$push.statusHistory);
      writes++;
      return structuredClone(record);
    },
    countDocuments: async filter => Number(matches(filter)), find: filter => cursor(matches(filter) ? [record] : []),
    distinct: async () => record.categories.map(line => line.categoryName),
    aggregate(pipeline) {
      if (pipeline.some(stage => stage.$unwind?.includeArrayIndex === 'categoryIndex')) {
        const index = pipeline.find(stage => stage.$match?.categoryIndex !== undefined)?.$match.categoryIndex;
        return cursor(categoryRecords().filter(line => index === undefined || line.categoryIndex === index));
      }
      return cursor([]);
    },
  };
  mongoose.connection.db = { collection(name) {
    if (name === 'collectionRequests') return requests;
    if (name === 'user') return { findOne: async ({ _id }) => ({ role: _id.$in[0].startsWith('customer') ? 'customer' : _id.$in[0].startsWith('admin') ? 'admin' : 'operator', active: _id.$in[0] !== 'operator-inactive' }), find: () => ({ toArray: async () => [] }) };
    if (name === 'session') return { findOne: async () => ({ _id: 'session' }) };
    if (name === 'notifications') return { createIndexes: async () => [], bulkWrite: async () => ({ upsertedCount: 1 }) };
    throw new Error('Unexpected collection: ' + name);
  } };
  mongoose.connection.readyState = 1;
  const a = await token('operator-a','operator'), b = await token('operator-b','operator'), customer = await token('customer-a','customer'), admin = await token('admin-a','admin');
  const body = { categoryIndex: 0, recyclableWeight: 0.1, nonRecyclableWeight: 0.2 };
  async function invoke(handler, jwt, { requestNumber = 'ECO-RECYCLE', payload = body, middleware = requireOperator, query = {}, categoryIndex = '0' } = {}) {
    const req = { get: name => name === 'authorization' && jwt ? `Bearer ${jwt}` : undefined, params: { requestNumber, categoryIndex }, body: payload, query };
    const res = { code: 200, status(code) { this.code = code; return this; }, set() { return this; }, json(data) { this.data = data; return this; } };
    await middleware(req, res, () => handler(req,res)); return res;
  }
  const save = (jwt, options) => invoke(recordOperatorRecycling, jwt, options);
  assert.equal((await save(null)).code,401);
  assert.equal((await save('invalid')).code,401);
  assert.equal((await save(customer)).code,403);
  assert.equal((await save(admin)).code,403);
  assert.equal((await save(await token('operator-inactive','operator'))).code,403);
  assert.equal((await save(b,{query:{operatorId:'operator-a'}})).code,404);
  assert.equal((await save(a,{requestNumber:'MISSING'})).code,404);
  assert.equal((await save(a,{requestNumber:'$invalid'})).code,400);
  assert.equal((await save(a,{requestNumber:''})).code,400);
  for(const payload of [{...body,recyclableWeight:0},{...body,recyclableWeight:0.2},{...body,recyclableWeight:-1},{...body,recyclableWeight:'0.1'},{...body,nonRecyclableWeight:0.201},{...body,categoryIndex:9},{...body,actualWeight:10},{...body,paymentStatus:'PAID'},{...body,status:'COMPLETED'},{...body,operatorId:'operator-b'}]) assert.equal((await save(a,{payload})).code,400);
  for(const status of ['REQUESTED','APPROVED','SCHEDULED','COLLECTED','AWAITING_PAYMENT','COMPLETED','REJECTED','CANCELLED']) {record.status=status; assert.equal((await save(a)).code,409);}
  record.status='PAID'; record.paymentStatus='UNPAID'; assert.equal((await save(a)).code,409);
  record=structuredClone(initial); delete record.categories[0].actualWeight; assert.equal((await save(a)).code,409);
  record=structuredClone(initial); record.categories[0].recyclableWeight=0.2; assert.equal((await save(a)).code,409);
  record=structuredClone(initial);
  assert.equal(writes,0);
  assert.equal((await invoke(getOperatorRequest,a)).data.data.recyclingRecording.allowed,true);
  const concurrent=await Promise.all([save(a),save(a)]);
  assert.deepEqual(concurrent.map(result=>result.code).sort(),[200,409]); assert.equal(writes,1);
  assert.equal(record.status,'PAID'); assert.equal(record.categories[0].processingStatus,'PROCESSED'); assert.equal(record.categories[0].processedBy,'operator-a'); assert.ok(record.categories[0].processedAt instanceof Date); assert.equal(record.statusHistory.length,2);
  assert.equal((await save(a)).code,409);
  assert.equal((await invoke(getCustomerRecyclingImpact,customer,{middleware:requireCustomer})).data.data.summary.completedCollections,0);
  assert.equal((await save(a,{payload:{categoryIndex:1,recyclableWeight:2,nonRecyclableWeight:1}})).code,400); assert.equal(record.status,'PAID');
  assert.equal((await save(a,{payload:{categoryIndex:1,recyclableWeight:0,nonRecyclableWeight:4}})).code,200);
  assert.equal(record.status,'COMPLETED'); assert.equal(record.paymentStatus,'PAID'); assert.equal(record.finalFee,initial.finalFee); assert.equal(writes,2);
  assert.deepEqual(record.categories.map(({recyclableWeight,nonRecyclableWeight,processingStatus,processedBy,processedAt,...line})=>line),initial.categories.map(({processingStatus,...line})=>line));
  assert.deepEqual(record.statusHistory.at(-1),{previousStatus:'PAID',status:'COMPLETED',at:record.updatedAt,actorId:'operator-a'});
  assert.equal((await save(a)).code,409);
  const detail=(await invoke(getOperatorRequest,a)).data.data; assert.equal(detail.categories[0].recyclableWeight,0.1); assert.equal(detail.categories[0].processedBy,undefined); assert.equal(detail.recyclingRecording.allowed,false);
  const list=(await invoke(listOperatorRequests,a)).data.data; assert.equal(list.requests[0].categories[1].nonRecyclableWeight,4);
  const overview=(await invoke(getOperatorDashboard,a)).data.data; assert.equal(overview.recentRequests[0].categories[0].processingStatus,'PROCESSED');
  const adminDetail=(await invoke(getAdminRequest,admin,{middleware:requireAdmin})).data.data; assert.equal(adminDetail.categories[0].nonRecyclableWeight,0.2);
  const recyclingRecord=(await invoke(getAdminRecyclingRecord,admin,{middleware:requireAdmin})).data.data; assert.equal(recyclingRecord.breakdownBalanced,true); assert.equal(recyclingRecord.recyclableWeight,0.1);
  assert.equal(summarizeAdminRecycling(categoryRecords()).stats.categoriesProcessed,2);
  const impact=(await invoke(getCustomerRecyclingImpact,customer,{middleware:requireCustomer})).data.data; assert.equal(impact.summary.completedCollections,1); assert.equal(impact.summary.recyclableWeight,0.1);
  // A legacy processed category with an invalid split cannot trigger completion.
  record=structuredClone(initial); Object.assign(record.categories[0],{processingStatus:'PROCESSED',recyclableWeight:0.1,nonRecyclableWeight:0.1});
  assert.equal((await save(a,{payload:{categoryIndex:1,recyclableWeight:1,nonRecyclableWeight:3}})).code,200); assert.equal(record.status,'PAID');
});
