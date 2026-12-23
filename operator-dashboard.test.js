import test from 'node:test';
import assert from 'node:assert/strict';
import { operatorAssignmentFilter } from './operator-dashboard.js';
import { requireOperator } from './customer-dashboard.js';

test('operator dashboard assignment filter uses only the authenticated operator id', () => {
  assert.deepEqual(operatorAssignmentFilter('verified-user-id'), {
    'operator.id': 'verified-user-id',
  });
  assert.deepEqual(operatorAssignmentFilter('another-operator'), {
    'operator.id': 'another-operator',
  });
});

test('operator middleware rejects requests without a bearer token', async () => {
  let statusCode;
  const response = {
    status(code) { statusCode = code; return this; },
    json() { return this; },
  };
  await requireOperator({ get: () => undefined }, response, () => assert.fail('next must not run'));
  assert.equal(statusCode, 401);
});
