import assert from 'node:assert/strict';
import test from 'node:test';
import { createPaymentReadiness } from './payment-readiness.js';
import { ensureStripePaymentIndexes } from './stripe-payments.js';

function fixture({ topology = { setName: 'fixture', logicalSessionTimeoutMinutes: 30, maxWireVersion: 7 }, configured = true, ensureIndexes = async () => {} } = {}) {
  const db = { admin: () => ({ command: async () => topology }) };
  const connection = { readyState: 1, db };
  const service = createPaymentReadiness({ connection, ensureIndexes, stripeStatus: { checkoutAvailable: configured, webhookAvailable: configured } });
  return { db, connection, service };
}

test('payment readiness requires initialized indexes and configured test webhook', async () => {
  const { service } = fixture();
  assert.equal(service.ready(), false);
  assert.equal(await service.initialize(), true);
  assert.equal(service.ready(), true);
  const missing = fixture({ configured: false });
  await missing.service.initialize();
  assert.equal(missing.service.ready(), false);
});

test('standalone, unsupported and failed index creation remain unavailable', async () => {
  for (const topology of [{ logicalSessionTimeoutMinutes: 30, maxWireVersion: 20 }, { setName: 'fixture', logicalSessionTimeoutMinutes: 30, maxWireVersion: 6 }, {}]) {
    const { service } = fixture({ topology });
    assert.equal(await service.initialize(), false);
    assert.equal(service.ready(), false);
  }
  const failed = fixture({ ensureIndexes: async () => { throw new Error('fixture'); } });
  assert.equal(await failed.service.initialize(), false);
  assert.equal(failed.service.ready(), false);
});

test('required payment indexes retain uniqueness and missing index APIs fail closed', async () => {
  let definitions;
  const payments = { createIndexes: async indexes => { definitions = indexes; } };
  const events = { createIndex: async () => 'fixture' };
  await ensureStripePaymentIndexes({ collection: name => name === 'payments' ? payments : events });
  for (const name of ['unique_stripe_request_attempt', 'unique_stripe_payment_reference', 'unique_stripe_checkout_session', 'unique_stripe_payment_intent', 'unique_verified_stripe_payment_per_request']) {
    assert.equal(definitions.find(index => index.name === name)?.unique, true);
  }
  await assert.rejects(ensureStripePaymentIndexes({ collection: () => ({}) }));
  await assert.rejects(ensureStripePaymentIndexes({ collection: name => name === 'payments' ? { createIndexes: async () => {} } : {} }));
});

test('disconnect invalidates initialization and reconnect must recheck', async () => {
  const { connection, service } = fixture();
  await service.initialize();
  connection.readyState = 0;
  service.reset();
  assert.equal(service.ready(), false);
  connection.readyState = 1;
  assert.equal(service.ready(), false);
  await service.initialize();
  assert.equal(service.ready(), true);
});

test('a stale asynchronous initialization cannot restore readiness after reset', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const { service } = fixture({ ensureIndexes: () => pending });
  const initialize = service.initialize();
  await Promise.resolve();
  service.reset();
  finish();
  assert.equal(await initialize, false);
  assert.equal(service.ready(), false);
});

test('middleware fails closed with 503 until protections are ready', async () => {
  const { service } = fixture();
  let calls = 0;
  const response = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(body) { this.body = body; return this; } };
  service.requireReady({}, response, () => { calls++; });
  assert.equal(response.statusCode, 503);
  assert.equal(calls, 0);
  await service.initialize();
  service.requireReady({}, response, () => { calls++; });
  assert.equal(calls, 1);
});
