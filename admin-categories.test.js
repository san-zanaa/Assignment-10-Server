import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  adminCategoryCreateSchema,
  adminCategoryQuerySchema,
  adminCategoryStatusSchema,
  adminCategoryUpdateSchema,
  createAdminCategory, publicCategories, updateAdminCategory, updateAdminCategoryStatus,
} from './admin-categories.js';
import { requireAdmin } from './customer-dashboard.js';
import { isSelectableCategory, pickupOptions } from './pickup-requests.js';

test('category list filters validate and use supported sort fields', () => {
  assert.deepEqual(adminCategoryQuerySchema.parse({}), { search: '', status: 'ALL', sort: 'name_asc', page: 1 });
  assert.equal(adminCategoryQuerySchema.safeParse({ status: 'PENDING' }).success, false);
  assert.equal(adminCategoryQuerySchema.safeParse({ sort: 'price_desc' }).success, false);
  assert.equal(adminCategoryQuerySchema.safeParse({ page: '3' }).success, true);
});

test('category create and update validate non-negative two-decimal pricing', () => {
  const category = { name: 'Paper', description: 'Clean paper and cardboard materials.', pricePerKg: 0.29, active: true };
  assert.equal(adminCategoryCreateSchema.safeParse(category).success, true);
  assert.equal(adminCategoryUpdateSchema.safeParse({ ...category, active: false }).success, false);
  assert.equal(adminCategoryCreateSchema.safeParse({ ...category, pricePerKg: -0.01 }).success, false);
  assert.equal(adminCategoryCreateSchema.safeParse({ ...category, pricePerKg: 0.299 }).success, false);
  assert.equal(adminCategoryCreateSchema.safeParse({ ...category, role: 'admin' }).success, false);
});

test('category status accepts only the active boolean', () => {
  assert.equal(adminCategoryStatusSchema.safeParse({ active: false }).success, true);
  assert.equal(adminCategoryStatusSchema.safeParse({ active: 'false' }).success, false);
});

test('only active categories with valid prices can be selected for new pickups', () => {
  assert.equal(isSelectableCategory({ name: 'Glass', pricePerKg: 1.25, active: true }), true);
  assert.equal(isSelectableCategory({ name: 'Glass', pricePerKg: 1.25, active: false }), false);
  assert.equal(isSelectableCategory({ name: 'Glass', pricePerKg: -1, active: true }), false);
  assert.equal(isSelectableCategory({ name: 'Glass', pricePerKg: 1.25 }), false);
});

test('category APIs reject unauthenticated requests through Admin middleware', async () => {
  let statusCode;
  const res = { status(code) { statusCode = code; return this; }, json() { return this; } };
  await requireAdmin({ get: () => undefined }, res, () => assert.fail('next must not run'));
  assert.equal(statusCode, 401);
});

test('live categories require an approved operational area fee before publishing', async (t) => {
  const previousDb = mongoose.connection.db;
  t.after(() => { mongoose.connection.db = previousDb; });
  const area = { _id: 'a', name: 'Area A', active: true };
  const other = { _id: 'b', name: 'Area B', active: true };
  let category;
  const categories = {
    createIndex: async () => {},
    findOne: async () => category,
    insertOne: async (record) => {
      category = { ...record, _id: 'paper' };
      return { insertedId: category._id };
    },
    findOneAndUpdate: async (filter, change) => {
      assert.equal(filter.updatedAt, category.updatedAt);
      Object.assign(category, change.$set);
      return category;
    },
    find: (filter) => ({
      sort() { return this; },
      toArray: async () => filter.active && !category.active ? [] : [category],
    }),
  };
  mongoose.connection.db = { collection: name => name === 'categories' ? categories : {
    find: () => ({ sort() { return this; }, toArray: async () => [area, other] }),
  } };
  const call = async (handler, body = {}, query = {}) => {
    const req = { body, query, params: { categoryId: 'paper' }, dataScope: { isDemo: { $ne: true } }, adminId: 'admin' };
    const res = {
      statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; return this; },
    };
    await handler(req, res);
    return res;
  };
  const input = { name: 'Paper', description: 'Clean paper and cardboard', pricePerKg: 4, active: false };
  const approve = { active: true, serviceAreaId: 'a', approvedPricePerKg: 8 };
  const options = async (serviceAreaId) => (await call(pickupOptions, {}, { serviceAreaId })).body.data.categories;
  assert.equal((await call(createAdminCategory, { ...input, active: true })).statusCode, 400);
  assert.equal((await call(createAdminCategory, input)).statusCode, 201);
  assert.equal((await call(updateAdminCategoryStatus, { active: true })).statusCode, 400);
  assert.equal((await call(updateAdminCategoryStatus, approve)).statusCode, 400);
  assert.equal((await call(updateAdminCategory, { fee: { serviceAreaId: 'a', pricePerKg: 8 } })).statusCode, 200);
  assert.equal(category.active, false);
  assert.deepEqual(await options('a'), []);
  assert.deepEqual((await call(publicCategories)).body.data, []);
  assert.equal((await call(updateAdminCategoryStatus, { ...approve, approvedPricePerKg: 7 })).statusCode, 400);
  area.active = false;
  assert.equal((await call(updateAdminCategoryStatus, approve)).statusCode, 400);
  area.active = true;
  assert.equal((await call(updateAdminCategoryStatus, approve)).statusCode, 200);
  assert.equal(category.active, true);
  assert.equal(category.pricePerKg, 4);
  assert.equal(category.collectionFees[0].approvedBy, 'admin');
  assert.equal((await options('a'))[0].pricePerKg, 8);
  assert.deepEqual(await options('b'), []);
  assert.equal((await call(publicCategories)).body.data[0].name, 'Paper');
  assert.equal((await call(updateAdminCategoryStatus, { active: false, serviceAreaId: 'a' })).statusCode, 200);
  assert.equal(category.active, false);
  assert.deepEqual(await options('a'), []);
  assert.deepEqual((await call(publicCategories)).body.data, []);
  assert.equal((await call(updateAdminCategoryStatus, approve)).statusCode, 200);
  assert.equal((await call(updateAdminCategoryStatus, { active: false })).statusCode, 200);
  assert.deepEqual(await options('a'), []);
  assert.deepEqual((await call(publicCategories)).body.data, []);
});
