import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adminAnalyticsQuerySchema,
  calculateRecyclingRate,
  resolveAnalyticsRange,
  verifiedPaymentRevenue,
} from './admin-analytics.js';
import { requireAdmin } from './customer-dashboard.js';

test('analytics date filter presets and custom bounds validate', () => {
  assert.equal(adminAnalyticsQuerySchema.parse({}).period, '30d');
  assert.equal(adminAnalyticsQuerySchema.safeParse({ period: 'custom' }).success, false);
  assert.equal(adminAnalyticsQuerySchema.safeParse({ period: 'custom', from: '2026-01-01', to: '2026-01-31' }).success, true);
  assert.equal(adminAnalyticsQuerySchema.safeParse({ period: 'custom', from: '2026-02-01', to: '2026-01-31' }).success, false);
  assert.equal(adminAnalyticsQuerySchema.safeParse({ period: 'all-time' }).success, false);
});

test('period presets resolve to inclusive Bangladesh local dates', () => {
  assert.deepEqual(resolveAnalyticsRange({ period: '7d' }, new Date('2026-06-10T12:00:00Z')), { from: '2026-06-04', to: '2026-06-10' });
  assert.deepEqual(resolveAnalyticsRange({ period: 'year' }, new Date('2026-06-10T12:00:00Z')), { from: '2026-01-01', to: '2026-06-10' });
  assert.deepEqual(resolveAnalyticsRange({ period: 'custom', from: '2026-04-01', to: '2026-04-05' }), { from: '2026-04-01', to: '2026-04-05' });
});

test('recycling rate safely uses actual collected weight and handles zero', () => {
  assert.equal(calculateRecyclingRate(2.5, 10), 25);
  assert.equal(calculateRecyclingRate(2.5, 0), 0);
  assert.equal(calculateRecyclingRate(-1, 10), 0);
});

test('revenue includes only successful records verified within the selected period', () => {
  const date = new Date('2026-04-10T09:00:00+06:00');
  assert.equal(verifiedPaymentRevenue([
    { status: 'PAID', verifiedAt: date, amount: 500 },
    { status: 'PENDING', verifiedAt: date, amount: 100 },
    { status: 'PAID', amount: 150 },
    { status: 'PAID', verifiedAt: new Date('2026-05-01T00:00:00Z'), amount: 250 },
    { status: 'PAID', verifiedAt: date, amount: -10 },
  ], '2026-04-01', '2026-04-30'), 500);
});

test('analytics endpoint requires Admin authentication', async () => {
  let statusCode;
  const res = { status(code) { statusCode = code; return this; }, json() { return this; } };
  await requireAdmin({ get: () => undefined }, res, () => assert.fail('next must not run'));
  assert.equal(statusCode, 401);
});
