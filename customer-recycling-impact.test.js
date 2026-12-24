import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCustomerImpact,
  customerRecyclingFilter,
} from './customer-recycling-impact.js';
import { requireCustomer } from './customer-dashboard.js';

function completedRequest({
  requestNumber = 'ECO-1',
  actualWeight = 2,
  recyclableWeight = 1.1,
  nonRecyclableWeight = 0.9,
  status = 'COMPLETED',
  paymentStatus = 'PAID',
  processingStatus = 'PROCESSED',
  collectedAt = new Date('2026-01-30T04:00:00.000Z'),
  completedAt = new Date('2026-02-02T04:00:00.000Z'),
} = {}) {
  return {
    requestNumber,
    status,
    paymentStatus,
    statusHistory: [
      { status: 'COLLECTED', at: collectedAt },
      { status: 'COMPLETED', at: completedAt },
    ],
    categories: [
      {
        categoryName: 'Paper',
        actualWeight,
        recyclableWeight,
        nonRecyclableWeight,
        processingStatus,
      },
    ],
  };
}

test('impact totals include completed paid records with balanced processed weights', () => {
  const impact = buildCustomerImpact([
    completedRequest(),
    completedRequest({
      requestNumber: 'ECO-2',
      status: 'PAID',
      actualWeight: 100,
    }),
    completedRequest({
      requestNumber: 'ECO-3',
      paymentStatus: 'UNPAID',
      actualWeight: 100,
    }),
    completedRequest({
      requestNumber: 'ECO-4',
      recyclableWeight: 1.11,
    }),
    completedRequest({
      requestNumber: 'ECO-5',
      processingStatus: 'PENDING',
    }),
  ]);

  assert.equal(impact.processedCategories, 1);
  assert.deepEqual(impact.summary, {
    totalCollectedWeight: 2,
    recyclableWeight: 1.1,
    nonRecyclableWeight: 0.9,
    recyclingRate: 55,
    completedCollections: 1,
  });
  assert.deepEqual(impact.categoryBreakdown, [
    {
      categoryName: 'Paper',
      collectedWeight: 2,
      recyclableWeight: 1.1,
      nonRecyclableWeight: 0.9,
    },
  ]);
  assert.deepEqual(impact.monthlyRecycling, [
    { month: '2026-02', recyclableWeight: 1.1 },
  ]);
  assert.equal(impact.recentRecords[0].collectionDate.toISOString(), collectedAtIso());
});

test('zero collected weight returns a zero recycling rate and empty series', () => {
  const impact = buildCustomerImpact([]);
  assert.equal(impact.summary.recyclingRate, 0);
  assert.equal(impact.summary.completedCollections, 0);
  assert.deepEqual(impact.categoryBreakdown, []);
  assert.deepEqual(impact.monthlyRecycling, []);
  assert.deepEqual(impact.recentRecords, []);
});

test('monthly contribution uses the Bangladesh month boundary', () => {
  const impact = buildCustomerImpact([
    completedRequest({ completedAt: new Date('2026-01-31T18:30:00.000Z') }),
  ]);
  assert.deepEqual(impact.monthlyRecycling, [
    { month: '2026-02', recyclableWeight: 1.1 },
  ]);
});

test('customer query is scoped to the authenticated identity and paid completed records', () => {
  const filter = customerRecyclingFilter('65f000000000000000000001');
  assert.equal(filter.status, 'COMPLETED');
  assert.equal(filter.paymentStatus, 'PAID');
  assert.equal(filter.customerId.$in[0], '65f000000000000000000001');
  assert.equal(String(filter.customerId.$in[1]), '65f000000000000000000001');
});

test('unauthenticated requests are rejected by the existing customer middleware', async () => {
  const response = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await requireCustomer({ get: () => undefined }, response, () => {
    assert.fail('unauthenticated request continued to the handler');
  });
  assert.equal(response.statusCode, 401);
});

function collectedAtIso() {
  return '2026-01-30T04:00:00.000Z';
}
