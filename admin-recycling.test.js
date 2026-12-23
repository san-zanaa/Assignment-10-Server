import test from 'node:test';
import assert from 'node:assert/strict';
import { adminRecyclingQuerySchema, summarizeAdminRecycling } from './admin-recycling.js';
import { requireAdmin } from './customer-dashboard.js';

test('recycling filters accept only supported processing statuses, sorting and date ranges', () => {
  assert.equal(adminRecyclingQuerySchema.parse({}).processingStatus, 'ALL');
  assert.equal(adminRecyclingQuerySchema.safeParse({ processingStatus: 'REJECTED' }).success, false);
  assert.equal(adminRecyclingQuerySchema.safeParse({ sort: 'category_asc' }).success, false);
  assert.equal(adminRecyclingQuerySchema.safeParse({ from: '2026-05-02', to: '2026-05-01' }).success, false);
  assert.equal(adminRecyclingQuerySchema.safeParse({ page: '3' }).success, true);
});

test('summary calculates collected weight, balanced breakdown and rate in hundredths', () => {
  const result = summarizeAdminRecycling([
    { requestNumber: 'ECO-1', status: 'COMPLETED', categoryName: 'Paper', actualWeight: 2, recyclableWeight: 1.25, nonRecyclableWeight: 0.75, processingStatus: 'PROCESSED', collectionDate: new Date('2026-04-03T05:00:00Z') },
    { requestNumber: 'ECO-1', status: 'COMPLETED', categoryName: 'Glass', actualWeight: 1, recyclableWeight: 0.5, nonRecyclableWeight: 0.5, processingStatus: 'PENDING', collectionDate: new Date('2026-04-03T05:00:00Z') },
    { requestNumber: 'ECO-2', status: 'COLLECTED', categoryName: 'Plastic', actualWeight: 4, recyclableWeight: 1, nonRecyclableWeight: 1, processingStatus: 'PROCESSED' },
  ]);
  assert.deepEqual(result.stats, { totalCollectedWeight: 7, recyclableWeight: 1.75, nonRecyclableWeight: 1.25, recyclingRate: 25, completedCollections: 1, categoriesProcessed: 1 });
  assert.equal(result.categoryBreakdown.length, 3);
  assert.deepEqual(result.monthly, [{ month: '2026-04', recyclableWeight: 1.75 }]);
});

test('unbalanced, invalid precision and negative splits are excluded from recycling totals', () => {
  const result = summarizeAdminRecycling([
    { requestNumber: 'ECO-1', status: 'COLLECTED', categoryName: 'Paper', actualWeight: 2, recyclableWeight: 1.1, nonRecyclableWeight: 0.8, processingStatus: 'PROCESSED' },
    { requestNumber: 'ECO-2', status: 'COLLECTED', categoryName: 'Glass', actualWeight: 1.001, recyclableWeight: 0.5, nonRecyclableWeight: 0.501, processingStatus: 'PROCESSED' },
    { requestNumber: 'ECO-3', status: 'COLLECTED', categoryName: 'Metal', actualWeight: 3, recyclableWeight: -1, nonRecyclableWeight: 4, processingStatus: 'PROCESSED' },
  ]);
  assert.equal(result.stats.totalCollectedWeight, 5);
  assert.equal(result.stats.recyclableWeight, 0);
  assert.equal(result.stats.nonRecyclableWeight, 0);
  assert.equal(result.stats.recyclingRate, 0);
  assert.equal(result.stats.categoriesProcessed, 0);
});

test('zero collected weight produces a safe zero recycling rate', () => {
  assert.equal(summarizeAdminRecycling([]).stats.recyclingRate, 0);
});

test('recycling API is protected by Admin role middleware', async () => {
  let statusCode;
  const res = { status(code) { statusCode = code; return this; }, json() { return this; } };
  await requireAdmin({ get: () => undefined }, res, () => assert.fail('next must not run'));
  assert.equal(statusCode, 401);
});

test('blank optional dates match an unfiltered list and invalid dates remain rejected', () => {
  const parsed = adminRecyclingQuerySchema.parse({ from: '', to: '' });
  assert.equal(parsed.from, undefined);
  assert.equal(parsed.to, undefined);
  assert.equal(adminRecyclingQuerySchema.safeParse({ from: '', to: '2026-12-23' }).success, true);
  assert.equal(adminRecyclingQuerySchema.safeParse({ from: 'invalid' }).success, false);
});
