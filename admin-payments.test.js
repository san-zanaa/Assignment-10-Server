import test from 'node:test';
import assert from 'node:assert/strict';
import { adminPaymentQuerySchema } from './admin-payments.js';
import { requireAdmin } from './customer-dashboard.js';

test('admin payment query validates supported filters and sorting', () => {
  assert.deepEqual(adminPaymentQuerySchema.parse({}), {
    search: '', status: 'ALL', method: 'ALL', sort: 'date_desc', page: 1,
  });
  assert.equal(adminPaymentQuerySchema.safeParse({ status: 'REFUNDED' }).success, false);
  assert.equal(adminPaymentQuerySchema.safeParse({ sort: 'random' }).success, false);
  assert.equal(adminPaymentQuerySchema.safeParse({ page: '2' }).success, true);
  assert.equal(adminPaymentQuerySchema.safeParse({ paymentStatus: 'PAID' }).success, false);
});

test('admin payment date range must be ordered and valid', () => {
  assert.equal(adminPaymentQuerySchema.safeParse({ from: '2026-12-01', to: '2026-12-02' }).success, true);
  assert.equal(adminPaymentQuerySchema.safeParse({ from: '2026-12-03', to: '2026-12-02' }).success, false);
  assert.equal(adminPaymentQuerySchema.safeParse({ from: 'not-a-date' }).success, false);
});

test('payment API uses Admin-only role middleware', async () => {
  let statusCode;
  const res = { status(code) { statusCode = code; return this; }, json() { return this; } };
  await requireAdmin({ get: () => undefined }, res, () => assert.fail('next must not run'));
  assert.equal(statusCode, 401);
});

test('blank optional dates match an unfiltered list and invalid dates remain rejected', () => {
  const parsed = adminPaymentQuerySchema.parse({ from: '', to: '' });
  assert.equal(parsed.from, undefined);
  assert.equal(parsed.to, undefined);
  assert.equal(adminPaymentQuerySchema.safeParse({ from: '', to: '2026-12-23' }).success, true);
  assert.equal(adminPaymentQuerySchema.safeParse({ from: 'invalid' }).success, false);
});
