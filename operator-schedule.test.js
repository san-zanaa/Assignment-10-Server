import test from 'node:test';
import assert from 'node:assert/strict';
import {
  operatorScheduleFilter,
  operatorScheduleQuerySchema,
  operatorUpcomingFilter,
} from './operator-schedule.js';
import { requireOperator } from './customer-dashboard.js';

test('schedule range and status filters validate safely', () => {
  assert.equal(operatorScheduleQuerySchema.safeParse({ from: '2026-12-20', to: '2026-12-26' }).success, true);
  assert.equal(operatorScheduleQuerySchema.safeParse({ from: '2026-12-26', to: '2026-12-20' }).success, false);
  assert.equal(operatorScheduleQuerySchema.safeParse({ from: '2026-12-01', to: '2027-03-01' }).success, false);
  assert.equal(operatorScheduleQuerySchema.safeParse({ from: '2026-12-20', to: '2026-12-26', status: 'BROKEN' }).success, false);
  assert.equal(operatorScheduleQuerySchema.safeParse({ from: '2026-12-20', to: '2026-12-26', operatorId: 'other' }).success, false);
});

test('calendar and upcoming queries are scoped to the verified operator', () => {
  const calendar = operatorScheduleFilter('operator-a', '2026-12-20', '2026-12-26', 'SCHEDULED');
  assert.equal(calendar['operator.id'], 'operator-a');
  assert.equal(calendar.status, 'SCHEDULED');
  assert.equal(calendar['pickup.scheduledAt'].$gte.toISOString(), '2026-12-19T18:00:00.000Z');
  assert.equal(calendar['pickup.scheduledAt'].$lt.toISOString(), '2026-12-26T18:00:00.000Z');
  assert.deepEqual(operatorUpcomingFilter('operator-a', '2026-12-24', 'ALL'), {
    'operator.id': 'operator-a',
    status: 'SCHEDULED',
    'pickup.scheduledAt': { $gte: new Date('2026-12-23T18:00:00.000Z'), $lt: new Date('2026-12-24T18:00:00.000Z') },
  });
  assert.notDeepEqual(calendar['operator.id'], operatorScheduleFilter('operator-b', '2026-12-20', '2026-12-26')['operator.id']);
});

test('schedule API requires an authenticated Operator', async () => {
  let statusCode;
  const response = { status(code) { statusCode = code; return this; }, json() { return this; } };
  await requireOperator({ get: () => undefined }, response, () => assert.fail('next must not run'));
  assert.equal(statusCode, 401);
});
