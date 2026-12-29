import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { pickupOptions, estimatePickupRequest, createPickupRequest } from './pickup-requests.js';

test('pickup options and submission retain the active field in MongoDB projections', async (t) => {
  const previousDb = mongoose.connection.db;
  t.after(() => { mongoose.connection.db = previousDb; });
  const category = { _id: 'category-1', name: 'Paper', pricePerKg: 12.5, active: true, serviceAreaId: 'area-1', approvedPricePerKg: 12.5, approvedAt: new Date(), approvedBy: 'admin-1' };
  const area = { _id: 'area-1', name: 'Test area', active: true };
  let saved;
  function project(record, projection) {
    return Object.fromEntries(Object.entries(record).filter(([key]) => key === '_id' || projection[key] === 1));
  }
  mongoose.connection.db = {
    collection(name) {
      if (name === 'notifications') return { createIndexes: async () => [], bulkWrite: async () => ({ upsertedCount: 1 }) };
      if (name === 'user') return { find: () => ({ toArray: async () => [] }) };
      if (name === 'collectionRequests') return {
        findOne: async () => null,
        createIndexes: async () => [],
        insertOne: async (request) => { saved = request; return { insertedId: 'request-1' }; },
      };
      const record = name === 'categories' ? category : area;
      return {
        find(filter, { projection }) {
          const rows = [project(record, projection)];
          return { sort() { return this; }, async toArray() { return rows; } };
        },
        async findOne(filter, { projection }) {
          assert.equal(filter.active, true);
          return project(record, projection);
        },
      };
    },
  };
  const response = () => ({
    statusCode: 200, body: undefined,
    set() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; },
  });
  const options = response();
  await pickupOptions({ query: { serviceAreaId: area._id } }, options);
  assert.deepEqual(options.body.data.categories, [{ id: category._id, name: category.name, pricePerKg: category.pricePerKg, serviceAreaId: area._id }]);
  assert.deepEqual(options.body.data.serviceAreas, [{ id: area._id, name: area.name }]);
  const result = response();
  await createPickupRequest({
    customerId: 'customer-1', customerProfile: { name: 'Test Customer', email: 'customer@example.test' },
    body: { idempotencyKey: randomUUID(), categories: [{ categoryId: category._id, estimatedWeight: 2 }], contactName: 'Test Customer', phone: '01700000000', serviceAreaId: area._id, address: 'Test service area address', preferredDate: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10), preferredTime: '12:00' },
  }, result);
  assert.equal(result.statusCode, 201);
  assert.deepEqual(saved.statusHistory, [{ status: 'REQUESTED', at: saved.createdAt, actorId: 'customer-1' }]);
  assert.equal(saved.categories[0].unitPrice, 12.5);
  assert.equal(saved.estimatedFee, 25);
  assert.equal(saved.pickup.serviceAreaId, area._id);
});

test('pickup estimate uses current active database prices and rejects client totals', async (t) => {
  const previousDb = mongoose.connection.db;
  t.after(() => { mongoose.connection.db = previousDb; });
  const category = { _id: 'category-1', name: 'Paper', pricePerKg: 12.5, active: true, serviceAreaId: 'area-1', approvedPricePerKg: 12.5, approvedAt: new Date(), approvedBy: 'admin-1' };
  mongoose.connection.db = {
    collection(name) {
      const rows = name === 'categories' ? [category] : [{ _id: 'area-1', name: 'Mirpur', active: true }];
      return { find: () => ({ toArray: async () => rows }) };
    },
  };
  const response = () => ({
    statusCode: 200, body: undefined,
    set() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; },
  });

  const result = response();
  await estimatePickupRequest({ body: { serviceAreaId: 'area-1', categories: [{ categoryId: category._id, estimatedWeight: 2 }] } }, result);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body.data.lines, [{
    categoryId: category._id,
    categoryName: 'Paper',
    estimatedWeight: 2,
    unitPrice: 12.5,
    estimatedFee: 25,
  }]);
  assert.equal(result.body.data.estimatedFee, 25);

  const tampered = response();
  await estimatePickupRequest({ body: { serviceAreaId: 'area-1', categories: [{ categoryId: category._id, estimatedWeight: 2, unitPrice: 0.01 }] } }, tampered);
  assert.equal(tampered.statusCode, 400);
});

test('only published fees matching the chosen area are returned', async (t) => {
  const previousDb = mongoose.connection.db;
  t.after(() => { mongoose.connection.db = previousDb; });
  const areas = ['a', 'b'].map(_id => ({ _id, name: _id, active: true }));
  const fee = { serviceAreaId: 'a', pricePerKg: 8, active: true, approvedPricePerKg: 8, approvedAt: new Date(), approvedBy: 'admin' };
  const categories = [
    { _id: 'paper', name: 'Paper', active: true, collectionFees: [fee, { ...fee, serviceAreaId: 'b', active: false }] },
    { _id: 'hidden', name: 'Hidden', active: false, collectionFees: [fee] },
    { _id: 'glass', name: 'Glass', ...fee, approvedPricePerKg: 7 },
    { _id: 'plastic', name: 'Plastic', active: true, pricePerKg: 5 },
  ];
  mongoose.connection.db = { collection: name => ({
    find: () => ({ sort() { return this; }, toArray: async () => name === 'categories' ? categories : areas }),
  }) };
  const options = serviceAreaId => pickupOptions({ query: { serviceAreaId } }, { set() {}, json: result => result.data });
  assert.deepEqual((await options('a')).categories, [{ id: 'paper', name: 'Paper', pricePerKg: 8, serviceAreaId: 'a' }]);
  assert.deepEqual((await options('b')).categories, []);
  assert.deepEqual((await options()).categories, [
    { id: 'paper', name: 'Paper' },
    { id: 'glass', name: 'Glass' },
    { id: 'plastic', name: 'Plastic' },
  ]);
});
