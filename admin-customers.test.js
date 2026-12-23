import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adminCustomerProfileSchema,
  adminCustomerQuerySchema,
  adminCustomerStatusSchema,
} from './admin-customers.js';
import { requireAdmin } from './customer-dashboard.js';

test('customer management query defaults and validates status/date filters', () => {
  assert.deepEqual(adminCustomerQuerySchema.parse({}), {
    search: '', status: 'ALL', sort: 'newest', page: 1,
  });
  assert.equal(adminCustomerQuerySchema.safeParse({ status: 'UNKNOWN' }).success, false);
  assert.equal(adminCustomerQuerySchema.safeParse({ from: '2026-12-25', to: '2026-12-22' }).success, false);
  assert.equal(adminCustomerQuerySchema.safeParse({ sort: 'name_desc', page: '4' }).success, true);
});

test('customer profile updates accept name only and validate its length', () => {
  assert.equal(adminCustomerProfileSchema.safeParse({ name: 'Arohi Customer' }).success, true);
  assert.equal(adminCustomerProfileSchema.safeParse({ name: 'A' }).success, false);
  assert.equal(adminCustomerProfileSchema.safeParse({ name: 'Customer Name', role: 'admin' }).success, false);
  assert.equal(adminCustomerProfileSchema.safeParse({ name: 'Customer Name', email: 'changed@example.com' }).success, false);
});

test('customer status changes accept only a boolean active field', () => {
  assert.equal(adminCustomerStatusSchema.safeParse({ active: false }).success, true);
  assert.equal(adminCustomerStatusSchema.safeParse({ active: 'false' }).success, false);
  assert.equal(adminCustomerStatusSchema.safeParse({ active: true, role: 'admin' }).success, false);
});

test('customer management API role middleware rejects anonymous requests', async () => {
  let statusCode;
  const res = { status(code) { statusCode = code; return this; }, json() { return this; } };
  await requireAdmin({ get: () => undefined }, res, () => assert.fail('next must not run'));
  assert.equal(statusCode, 401);
});

test('blank optional dates match an unfiltered list and invalid dates remain rejected', () => {
  const parsed = adminCustomerQuerySchema.parse({ from: '', to: '' });
  assert.equal(parsed.from, undefined);
  assert.equal(parsed.to, undefined);
  assert.equal(adminCustomerQuerySchema.safeParse({ from: '', to: '2026-12-23' }).success, true);
  assert.equal(adminCustomerQuerySchema.safeParse({ from: 'invalid' }).success, false);
});
