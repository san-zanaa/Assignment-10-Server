import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { accounts, categories, areas, makePickup, scenarios } from './demo-data.js';
import { balanced } from './recycling-rules.js';
import { calculateFee } from './pickup-requests.js';
import { requestStatuses } from './admin-requests.js';

test('demo scenarios preserve ownership, saved pricing, lifecycle and recycling rules', () => {
  const now = new Date('2026-12-24T06:00:00Z');
  const withIds = records => records.map(item => ({ ...item, _id: new mongoose.Types.ObjectId() }));
  const users = withIds(accounts);
  const customers = users.filter(user => user.role === 'customer');
  const operators = users.filter(user => user.role === 'operator');
  const catalog = withIds(categories);
  const serviceAreas = withIds(areas);
  const records = scenarios(now).map(scenario =>
    makePickup(scenario, catalog, serviceAreas, customers, operators, 'admin', now));
  const requests = records.map(record => record.request);
  assert.deepEqual(new Set(requests.map(req => req.status)), new Set(requestStatuses));
  assert.equal(new Set(requests.map(req => req.requestNumber)).size, requests.length);
  assert.deepEqual(new Set(records.filter(r => r.payment).map(r => r.payment.status)),
    new Set(['PAID', 'PENDING', 'UNPAID', 'FAILED']));
  for (const { request, payment } of records) {
    assert.equal(request.isDemo, true);
    assert.ok(customers.some(user => user._id.equals(request.customerId)));
    assert.ok(serviceAreas.some(area => area._id.equals(request.pickup.serviceAreaId)));
    if (request.operator) assert.ok(operators.some(op => op.active && op._id.equals(request.operator.id)));
    assert.equal(request.statusHistory.at(-1).status, request.status);
    for (const [index, event] of request.statusHistory.entries()) {
      assert.ok(event.at <= now);
      if (index) {
        const previous = request.statusHistory[index - 1];
        assert.equal(event.previousStatus, previous.status);
        assert.ok(event.at >= previous.at);
      }
    }
    assert.equal(request.estimatedFee, calculateFee(request.categories, 'estimatedWeight'));
    for (const line of request.categories) {
      assert.equal(catalog.find(item => item._id.equals(line.categoryId)).pricePerKg, line.unitPrice);
      if (line.processingStatus === 'PROCESSED') {
        assert.ok(balanced(line));
        assert.equal(request.paymentStatus, 'PAID');
        assert.equal(line.processedBy, request.operator.id);
      } else assert.notEqual(request.status, 'COMPLETED');
    }
    if (payment) {
      assert.equal(payment.isDemo, true);
      assert.equal(payment.status, request.paymentStatus);
      assert.equal(payment.requestNumber, request.requestNumber);
      assert.ok(payment.customerId.equals(request.customerId));
      assert.equal(payment.amount, calculateFee(request.categories, 'actualWeight'));
      assert.equal(payment.amount, request.finalFee);
      assert.equal(Boolean(payment.verifiedAt), payment.status === 'PAID');
    } else assert.equal(request.paymentStatus, 'UNPAID');
  }
});
