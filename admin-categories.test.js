import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adminCategoryCreateSchema,
  adminCategoryQuerySchema,
  adminCategoryStatusSchema,
  adminCategoryUpdateSchema,
} from './admin-categories.js';
import { requireAdmin } from './customer-dashboard.js';
import { isSelectableCategory } from './pickup-requests.js';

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
