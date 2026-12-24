import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { requireOperator } from './customer-dashboard.js';
import { buildHistoryPipeline, collectionHistoryStatuses, listOperatorHistory, operatorHistoryQuerySchema } from './operator-history.js';
import { getOperatorRequest, collectOperatorRequest, recordOperatorWeights, recordOperatorRecycling } from './operator-requests.js';

test('history query validates all filters, date bounds and stable pagination', () => {
  assert.equal(operatorHistoryQuerySchema.parse({}).page, 1);
  const query = operatorHistoryQuerySchema.parse({ search: 'ECO.[1]', category: 'Paper', status: 'COMPLETED', from: '2026-12-23', to: '2026-12-23', sort: 'oldest', page: '2' });
  const pipeline = buildHistoryPipeline('operator-a', query);
  assert.deepEqual(pipeline[0].$match, { 'operator.id': 'operator-a', status: { $in: collectionHistoryStatuses } });
  const records = pipeline[2].$facet.records;
  assert.equal(records[0].$match.status, 'COMPLETED');
  assert.deepEqual(records[0].$match.$and[0], { 'categories.categoryName': 'Paper' });
  assert.equal(records[0].$match.$and[1].$or[0].requestNumber.test('ECO.[1]'), true);
  assert.equal(records[0].$match.$and[1].$or[0].requestNumber.test('ECOX1'), false);
  assert.equal(records[0].$match.collectionDate.$gte.toISOString(), '2026-12-22T18:00:00.000Z');
  assert.equal(records[0].$match.collectionDate.$lt.toISOString(), '2026-12-23T18:00:00.000Z');
  assert.deepEqual(records[2].$sort, { missingCollectionDate: 1, collectionDate: 1, _id: 1 });
  assert.deepEqual(records.slice(3), [{ $skip: 10 }, { $limit: 10 }]);
  assert.deepEqual(pipeline[2].$facet.total[0], records[0]);
  for (const invalid of [{ operatorId: 'operator-b' }, { page: '0' }, { page: '1.5' }, { page: '10001' }, { page: ['1'] }, { page: '1e2' }, { status: 'REQUESTED' }, { sort: 'wrong' }, { from: '2026-02-30' }, { from: '2026-12-24', to: '2026-12-23' }, { search: 'x'.repeat(101) }, { category: ['Paper'] }]) assert.equal(operatorHistoryQuerySchema.safeParse(invalid).success, false);
});

test('history handler scopes real read queries and preserves completed data', async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...await exportJWK(publicKey), kid: 'history-test', alg: 'EdDSA' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [jwk] }));
  const issuer = process.env.JWT_ISSUER || (process.env.BETTER_AUTH_URL || process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const token = (id, role) => new SignJWT({ role, sessionId: `session-${id}` }).setProtectedHeader({ alg: 'EdDSA', kid: jwk.kid }).setSubject(id).setIssuer(issuer).setAudience(process.env.JWT_AUDIENCE || 'ecocycle-api').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const make = (id, operatorId, date, status = 'COMPLETED', customerName = 'Fixture customer', categoryName = 'Paper') => ({
    _id: id, requestNumber: `ECO-${id}`, operator: { id: operatorId, name: 'Fixture operator' }, customer: { name: customerName, email: 'private@example.test' }, status, paymentStatus: 'PAID',
    categories: [{ categoryName, estimatedWeight: 5, actualWeight: 4, recyclableWeight: 3, nonRecyclableWeight: 1, unitPrice: 25, processingStatus: 'PROCESSED' }],
    pickup: { address: 'Fixture address', serviceAreaName: 'Fixture area', scheduledDate: '2026-12-23', scheduledTime: '10:00', phone: 'private', instructions: 'private' },
    ...(date ? { collectionDate: new Date(date) } : {}), statusHistory: [],
  });
  const records = Array.from({ length: 12 }, (_, index) => make(String(index).padStart(2, '0'), 'operator-a', `2026-12-${String(index + 1).padStart(2, '0')}T01:00:00Z`));
  const legacy = make('LEGACY', 'operator-a', null, 'PAID', 'Legacy customer', 'Plastic');
  legacy.statusHistory = [{ status: 'COLLECTED', at: new Date('2026-12-23T16:00:00Z'), actorId: 'private' }];
  records.push(legacy, make('UNKNOWN', 'operator-a', null, 'COLLECTED'), make('OTHER', 'operator-b', '2026-12-23T17:00:00Z', 'COMPLETED', 'Other operator customer', 'Metal'), make('FUTURE', 'operator-a', '2026-12-24T01:00:00Z', 'SCHEDULED'));
  records.push({ ...make('DEMO', 'operator-a', '2026-12-24T01:00:00Z'), isDemo: true });
  const previousDb = mongoose.connection.db, previousState = mongoose.connection.readyState;
  t.after(() => { mongoose.connection.db = previousDb; mongoose.connection.readyState = previousState; });

  function fields(document, key) { return key.split('.').reduce((values, part) => values.flatMap(value => Array.isArray(value?.[part]) ? value[part] : [value?.[part]]), [document]); }
  function matches(document, filter) {
    return Object.entries(filter).every(([key, expected]) => {
      if (key === '$and') return expected.every(clause => matches(document, clause));
      if (key === '$or') return expected.some(clause => matches(document, clause));
      return fields(document, key).some(actual => {
        if (expected && '$ne' in Object(expected)) return actual !== expected.$ne;
        if (expected instanceof RegExp) return typeof actual === 'string' && expected.test(actual);
        if (expected && typeof expected === 'object' && '$in' in expected) return expected.$in.includes(actual);
        if (expected && typeof expected === 'object') return actual instanceof Date && (!('$gte' in expected) || actual >= expected.$gte) && (!('$lt' in expected) || actual < expected.$lt);
        return actual === expected;
      });
    });
  }
  let queries = 0, attemptedUpdates = 0;
  mongoose.connection.db = { collection(name) {
    if (name === 'user') return { findOne: async ({ _id }) => ({ role: 'operator', active: _id.$in[0] !== 'operator-inactive' }) };
    if (name === 'session') return { findOne: async () => ({ _id: 'session' }) };
    assert.equal(name, 'collectionRequests');
    return {
      aggregate(pipeline) {
        queries++;
        assert.equal(typeof pipeline[0].$match['operator.id'], 'string');
        assert.deepEqual(pipeline[0].$match.status.$in, collectionHistoryStatuses);
        assert.equal(pipeline[1].$project['customer.email'], undefined);
        assert.equal(pipeline[1].$project['pickup.phone'], undefined);
        assert.equal(pipeline[1].$project['categories.unitPrice'], undefined);
        assert.equal(pipeline[1].$project.collectionDate.$cond[2].$let.in.$ifNull[0].$arrayElemAt[1], -1);
        const owned = records.filter(record => matches(record, pipeline[0].$match)).map(record => ({ ...record, collectionDate: record.collectionDate ?? record.statusHistory.findLast(event => event.status === 'COLLECTED' && event.at instanceof Date)?.at ?? null }));
        const stages = pipeline[2].$facet.records;
        const filtered = owned.filter(record => matches(record, stages[0].$match));
        const direction = stages[2].$sort.collectionDate;
        filtered.sort((a,b) => Number(!a.collectionDate) - Number(!b.collectionDate) || direction * ((a.collectionDate?.getTime() ?? 0) - (b.collectionDate?.getTime() ?? 0) || a._id.localeCompare(b._id)));
        const result = { records: filtered.slice(stages[3].$skip, stages[3].$skip + stages[4].$limit), total: [{ count: filtered.length }], categories: [...new Set(owned.flatMap(record => record.categories.map(line => line.categoryName)))].sort().map(_id => ({ _id })) };
        return { toArray: async () => [structuredClone(result)] };
      },
      async findOne(filter) { return structuredClone(records.find(record => matches(record, filter)) ?? null); },
      async findOneAndUpdate(filter) { attemptedUpdates++; assert.equal(records.some(record => matches(record, filter)), false); return null; },
    };
  } };
  mongoose.connection.readyState = 1;
  const a = await token('operator-a','operator'), b = await token('operator-b','operator'), empty = await token('operator-empty','operator');
  async function invoke(handler, jwt, query = {}, requestNumber = 'ECO-00', body = {}) {
    const req = { get: name => name === 'authorization' && jwt ? `Bearer ${jwt}` : undefined, query, params: { requestNumber }, body };
    const res = { code: 200, headers: {}, status(code) { this.code = code; return this; }, set(name,value) { this.headers[name] = value; return this; }, json(data) { this.data = data; return this; } };
    await requireOperator(req,res,()=>handler(req,res)); return res;
  }
  const list = (jwt, query) => invoke(listOperatorHistory,jwt,query);
  const first = await list(a,{});
  assert.equal(first.code,200); assert.equal(first.headers['Cache-Control'],'private, no-store');
  assert.equal(first.data.data.total,14); assert.equal(first.data.data.records.length,10);
  assert.equal(first.data.data.records[0].requestNumber,'ECO-LEGACY');
  assert.equal(first.data.data.records[0].collectionDate.toISOString(),'2026-12-23T16:00:00.000Z');
  assert.deepEqual(first.data.data.categories,['Paper','Plastic']);
  const second=(await list(a,{page:'2'})).data.data; assert.equal(second.records.length,4); assert.equal(second.records.at(-1).requestNumber,'ECO-UNKNOWN'); assert.equal(second.records.at(-1).collectionDate,null);
  assert.equal((await list(a,{sort:'oldest'})).data.data.records[0].requestNumber,'ECO-00');
  assert.equal((await list(a,{search:'legacy CUSTOMER'})).data.data.total,1);
  assert.equal((await list(a,{search:'ECO-03'})).data.data.total,1);
  assert.equal((await list(a,{category:'Plastic',status:'PAID',from:'2026-12-23',to:'2026-12-23'})).data.data.total,1);
  assert.equal((await list(a,{from:'2026-12-24',to:'2026-12-24'})).data.data.total,0);
  assert.equal((await list(a,{search:'Other operator customer'})).data.data.total,0);
  assert.equal((await list(b,{})).data.data.records[0].requestNumber,'ECO-OTHER');
  assert.equal((await list(empty,{})).data.data.total,0);
  const publicRecord=first.data.data.records[0]; assert.equal(publicRecord.customer,undefined); assert.equal(publicRecord.pickup,undefined); assert.equal(publicRecord.categories[0].unitPrice,undefined);
  const beforeDenied=queries;
  assert.equal((await list(null,{})).code,401); assert.equal((await list(await token('customer-a','customer'),{})).code,403); assert.equal((await list(await token('operator-inactive','operator'),{})).code,403); assert.equal((await list(a,{operatorId:'operator-b'})).code,400); assert.equal((await list(a,{page:'0'})).code,400); assert.equal(queries,beforeDenied);
  assert.equal((await invoke(getOperatorRequest,b,{},'ECO-LEGACY')).code,404);
  const detail=(await invoke(getOperatorRequest,a,{},'ECO-LEGACY')).data.data; assert.equal(detail.collectionDate.toISOString(),'2026-12-23T16:00:00.000Z');
  assert.equal((await invoke(collectOperatorRequest,a,{},'ECO-00')).code,409);
  assert.equal((await invoke(recordOperatorWeights,a,{},'ECO-00',{weights:[{categoryIndex:0,actualWeight:3}]})).code,409);
  assert.equal((await invoke(recordOperatorRecycling,a,{},'ECO-00',{categoryIndex:0,recyclableWeight:2,nonRecyclableWeight:2})).code,409);
  assert.equal(attemptedUpdates,1); assert.equal(records[0].status,'COMPLETED'); assert.equal(records[0].categories[0].actualWeight,4);
});
