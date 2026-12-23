import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adminRequestQuerySchema,
  assignAdminRequestSchema,
  canAdminTransition,
  rejectAdminRequestSchema,
  scheduleAdminRequestSchema,
} from './admin-requests.js';
import { requireAdmin, requireCustomer } from './customer-dashboard.js';

test('admin request filters validate and default safely', () => {
  assert.deepEqual(adminRequestQuerySchema.parse({}), {
    search: '', status: 'ALL', category: '', serviceArea: '', sort: 'newest', page: 1,
  });
  assert.equal(adminRequestQuerySchema.safeParse({ status: 'UNKNOWN' }).success, false);
  assert.equal(adminRequestQuerySchema.safeParse({ from: '2026-12-20', to: '2026-12-19' }).success, false);
});

test('admin action transition matrix follows request lifecycle', () => {
  assert.equal(canAdminTransition('REQUESTED', 'approve'), true);
  assert.equal(canAdminTransition('REQUESTED', 'reject'), true);
  assert.equal(canAdminTransition('APPROVED', 'assign'), true);
  assert.equal(canAdminTransition('SCHEDULED', 'assign'), true);
  assert.equal(canAdminTransition('SCHEDULED', 'schedule'), true);
  assert.equal(canAdminTransition('REQUESTED', 'assign'), false);
  assert.equal(canAdminTransition('COLLECTED', 'schedule'), false);
  assert.equal(canAdminTransition('PAID', 'assign'), false);
});

test('admin actions reject malformed and privileged fields', () => {
  assert.equal(rejectAdminRequestSchema.safeParse({ reason: 'too short' }).success, false);
  assert.equal(rejectAdminRequestSchema.safeParse({ reason: 'Customer request cannot be serviced' }).success, true);
  assert.equal(rejectAdminRequestSchema.safeParse({ reason: 'Valid rejection reason', status: 'PAID' }).success, false);
  const assignment = { operatorId: 'operator-id', scheduledDate: '2026-12-23', scheduledTime: '09:30' };
  assert.equal(assignAdminRequestSchema.safeParse(assignment).success, true);
  assert.equal(assignAdminRequestSchema.safeParse({ ...assignment, status: 'PAID' }).success, false);
  assert.equal(scheduleAdminRequestSchema.safeParse({ scheduledDate: '2026-12-23', scheduledTime: '25:00' }).success, false);
});

test('admin and customer middleware reject unauthenticated requests', async () => {
  for (const middleware of [requireAdmin, requireCustomer]) {
    let statusCode;
    let responseBody;
    const response = {
      status(code) { statusCode = code; return this; },
      json(body) { responseBody = body; return this; },
    };
    await middleware({ get: () => undefined }, response, () => assert.fail('next must not run'));
    assert.equal(statusCode, 401);
    assert.equal(responseBody.message, 'Authentication required');
  }
});

test('blank optional dates match an unfiltered list and invalid dates remain rejected', () => {
  const parsed = adminRequestQuerySchema.parse({ from: '', to: '' });
  assert.equal(parsed.from, undefined);
  assert.equal(parsed.to, undefined);
  assert.equal(adminRequestQuerySchema.safeParse({ from: '', to: '2026-12-23' }).success, true);
  assert.equal(adminRequestQuerySchema.safeParse({ from: 'invalid' }).success, false);
});
