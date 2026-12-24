import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { pickupOptions, estimatePickupRequest, createPickupRequest } from './pickup-requests.js';

test('pickup options and submission retain the active field in MongoDB projections', async (t) => {
  const previousDb = mongoose.connection.db;
  t.after(() => { mongoose.connection.db = previousDb; });
  const category = { _id: 'category-1', name: 'Paper', pricePerKg: 12.5, active: true };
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
          if (name === 'categories') assert.equal(filter.active, true);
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
  await pickupOptions({}, options);
  assert.deepEqual(options.body.data.categories, [{ id: category._id, name: category.name, pricePerKg: category.pricePerKg }]);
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
  const category = { _id: 'category-1', name: 'Paper', pricePerKg: 12.5, active: true };
  mongoose.connection.db = {
    collection(name) {
      assert.equal(name, 'categories');
      return { find: (filter) => ({ toArray: async () => {
        assert.equal(filter.active, true);
        return [category];
      } }) };
    },
  };
  const response = () => ({
    statusCode: 200, body: undefined,
    set() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; },
  });

  const result = response();
  await estimatePickupRequest({ body: { categories: [{ categoryId: category._id, estimatedWeight: 2 }] } }, result);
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
  await estimatePickupRequest({ body: { categories: [{ categoryId: category._id, estimatedWeight: 2, unitPrice: 0.01 }] } }, tampered);
  assert.equal(tampered.statusCode, 400);
});
