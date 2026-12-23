import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOperatorRequestFilter,
  canOperatorCollect,
  operatorCollectionFilter,
  operatorCollectBodySchema,
  operatorAssignedFilter,
  operatorRequestQuerySchema,
} from './operator-requests.js';
import { requireOperator } from './customer-dashboard.js';

test('operator request list filters validate and apply safe defaults', () => {
  assert.deepEqual(operatorRequestQuerySchema.parse({}), {
    search: '', status: 'ALL', category: '', pickupDate: '', sort: 'pickup_asc', page: 1,
  });
  assert.equal(operatorRequestQuerySchema.safeParse({ status: 'INVALID' }).success, false);
  assert.equal(operatorRequestQuerySchema.safeParse({ pickupDate: '2026-02-30' }).success, false);
  assert.equal(operatorRequestQuerySchema.safeParse({ page: '4', sort: 'created_oldest' }).success, true);
  assert.equal(operatorRequestQuerySchema.safeParse({ operatorId: 'another-user' }).success, false);
});

test('operator request list queries always scope all filters to the verified operator', () => {
  const filters = operatorRequestQuerySchema.parse({ search: 'ECO-10', status: 'SCHEDULED', category: 'Paper', pickupDate: '2026-12-24' });
  const query = buildOperatorRequestFilter('verified-operator', filters);
  assert.equal(query['operator.id'], 'verified-operator');
  assert.deepEqual(query.$and[0], { status: 'SCHEDULED' });
  assert.deepEqual(query.$and[1], { 'categories.categoryName': 'Paper' });
  assert.deepEqual(operatorAssignedFilter('operator-a', 'ECO-10'), { 'operator.id': 'operator-a', requestNumber: 'ECO-10' });
  assert.deepEqual(operatorCollectionFilter('operator-a', 'ECO-10'), { 'operator.id': 'operator-a', requestNumber: 'ECO-10', status: 'SCHEDULED' });
  assert.notDeepEqual(operatorAssignedFilter('operator-a', 'ECO-10'), operatorAssignedFilter('operator-b', 'ECO-10'));
});

test('only scheduled requests can be marked collected', () => {
  assert.equal(canOperatorCollect('SCHEDULED'), true);
  for (const status of ['REQUESTED', 'APPROVED', 'COLLECTED', 'AWAITING_PAYMENT', 'PAID', 'COMPLETED', 'REJECTED', 'CANCELLED'])
    assert.equal(canOperatorCollect(status), false);
});

test('collection confirmation rejects client-controlled status, weight, and payment fields', () => {
  assert.equal(operatorCollectBodySchema.safeParse({}).success, true);
  assert.equal(operatorCollectBodySchema.safeParse({ status: 'COMPLETED' }).success, false);
  assert.equal(operatorCollectBodySchema.safeParse({ actualWeight: 4 }).success, false);
  assert.equal(operatorCollectBodySchema.safeParse({ paymentStatus: 'PAID' }).success, false);
});

test('operator middleware rejects anonymous requests', async () => {
  let statusCode;
  const response = { status(code) { statusCode = code; return this; }, json() { return this; } };
  await requireOperator({ get: () => undefined }, response, () => assert.fail('next must not run'));
  assert.equal(statusCode, 401);
});
