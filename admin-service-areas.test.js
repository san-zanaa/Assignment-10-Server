import test from 'node:test';
import assert from 'node:assert/strict';
import {
  serviceAreaCreateSchema,
  serviceAreaQuerySchema,
  serviceAreaStatusSchema,
  serviceAreaUpdateSchema,
} from './admin-service-areas.js';
import { requireAdmin } from './customer-dashboard.js';
import { isSelectableServiceArea } from './service-area-rules.js';

test('service area filters validate supported status, sort and pagination', () => {
  assert.deepEqual(serviceAreaQuerySchema.parse({}), { search: '', status: 'ALL', sort: 'name_asc', page: 1 });
  assert.equal(serviceAreaQuerySchema.safeParse({ status: 'PENDING' }).success, false);
  assert.equal(serviceAreaQuerySchema.safeParse({ sort: 'city_asc' }).success, false);
  assert.equal(serviceAreaQuerySchema.safeParse({ page: '2' }).success, true);
});

test('service area create and update accept only supported fields', () => {
  assert.equal(serviceAreaCreateSchema.safeParse({ name: 'Mirpur', active: true }).success, true);
  assert.equal(serviceAreaCreateSchema.safeParse({ name: 'M', active: true }).success, false);
  assert.equal(serviceAreaUpdateSchema.safeParse({ name: 'Mirpur 10' }).success, true);
  assert.equal(serviceAreaUpdateSchema.safeParse({ name: 'Mirpur 10', active: false }).success, false);
  assert.equal(serviceAreaCreateSchema.safeParse({ name: 'Mirpur', active: true, operatorId: 'op-1' }).success, false);
});

test('service area status only accepts the active boolean', () => {
  assert.equal(serviceAreaStatusSchema.safeParse({ active: false }).success, true);
  assert.equal(serviceAreaStatusSchema.safeParse({ active: 'false' }).success, false);
});

test('inactive, missing and malformed service areas are not selectable for pickup', () => {
  assert.equal(isSelectableServiceArea({ name: 'Mirpur', active: true }), true);
  assert.equal(isSelectableServiceArea({ name: 'Mirpur', active: false }), false);
  assert.equal(isSelectableServiceArea({ name: 'Mirpur' }), false);
  assert.equal(isSelectableServiceArea({ name: '  ', active: true }), false);
});

test('service area API routes use Admin-only middleware', async () => {
  let statusCode;
  const res = { status(code) { statusCode = code; return this; }, json() { return this; } };
  await requireAdmin({ get: () => undefined }, res, () => assert.fail('next must not run'));
  assert.equal(statusCode, 401);
});
