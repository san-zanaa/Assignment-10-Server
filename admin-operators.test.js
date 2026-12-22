import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adminOperatorProfileSchema,
  adminOperatorQuerySchema,
  adminOperatorStatusSchema,
} from './admin-operators.js';
import { requireAdmin } from './customer-dashboard.js';

test('operator filters validate supported status, sort and pagination', () => {
  assert.deepEqual(adminOperatorQuerySchema.parse({}), { search: '', status: 'ALL', sort: 'newest', page: 1 });
  assert.equal(adminOperatorQuerySchema.safeParse({ status: 'UNKNOWN' }).success, false);
  assert.equal(adminOperatorQuerySchema.safeParse({ sort: 'name_asc', page: '3' }).success, true);
});

test('operator profile accepts only a valid name', () => {
  assert.equal(adminOperatorProfileSchema.safeParse({ name: 'Operator One' }).success, true);
  assert.equal(adminOperatorProfileSchema.safeParse({ name: 'A' }).success, false);
  assert.equal(adminOperatorProfileSchema.safeParse({ name: 'Operator One', role: 'admin' }).success, false);
  assert.equal(adminOperatorProfileSchema.safeParse({ name: 'Operator One', email: 'new@example.com' }).success, false);
});

test('operator account status requires boolean active and rejects extra fields', () => {
  assert.equal(adminOperatorStatusSchema.safeParse({ active: false }).success, true);
  assert.equal(adminOperatorStatusSchema.safeParse({ active: 'false' }).success, false);
  assert.equal(adminOperatorStatusSchema.safeParse({ active: true, role: 'admin' }).success, false);
});

test('operator APIs reject unauthenticated requests through Admin middleware', async () => {
  let statusCode;
  const res = { status(code) { statusCode = code; return this; }, json() { return this; } };
  await requireAdmin({ get: () => undefined }, res, () => assert.fail('next must not run'));
  assert.equal(statusCode, 401);
});
