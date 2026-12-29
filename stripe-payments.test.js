import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import test from 'node:test';
import { createStripePaymentHandlers, stripeAmountMinor } from './stripe-payments.js';
import { stripeEnvironment } from './stripe-config.js';

test('checkout rejects missing webhook configuration before creating an attempt', async () => {
  const fixture = createFixture();
  const handlers = createStripePaymentHandlers({
    getDb: () => fixture.db,
    getConfig: () => ({ checkoutAvailable: false, webhookSecret: '' }),
    getStripe: () => { throw new Error('Stripe must not be contacted'); },
  });
  const response = fixture.res();
  await handlers.createCheckoutSession(fixture.req(), response);
  assert.equal(response.statusCode, 503);
  assert.equal(fixture.payments().length, 0);
});

function same(a, b) {
  if (a instanceof ObjectId || b instanceof ObjectId || (a && typeof a.toHexString === 'function') || (b && typeof b.toHexString === 'function')) return String(a) === String(b);
  return a === b;
}

function matches(document, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return expected.some((part) => matches(document, part));
    const actual = document[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date) && !(expected instanceof ObjectId) && typeof expected.toHexString !== 'function') {
      return Object.entries(expected).every(([operator, value]) => {
        if (operator === '$in') return value.some((candidate) => same(actual, candidate));
        if (operator === '$ne') return !same(actual, value);
        if (operator === '$exists') return (actual !== undefined) === value;
        return false;
      });
    }
    return same(actual, expected);
  });
}

function copy(document) {
  if (!document) return document;
  return {
    ...document,
    ...(Array.isArray(document.webhookEventIds) ? { webhookEventIds: [...document.webhookEventIds] } : {}),
    ...(Array.isArray(document.statusHistory) ? { statusHistory: document.statusHistory.map((entry) => ({ ...entry })) } : {}),
  };
}

function apply(document, update) {
  for (const [key, value] of Object.entries(update.$set || {})) document[key] = value;
  for (const key of Object.keys(update.$unset || {})) delete document[key];
  for (const [key, value] of Object.entries(update.$inc || {})) document[key] = (document[key] || 0) + value;
  for (const [key, value] of Object.entries(update.$push || {})) (document[key] ||= []).push(value);
  for (const [key, value] of Object.entries(update.$addToSet || {})) {
    const target = (document[key] ||= []);
    if (!target.some((item) => same(item, value))) target.push(value);
  }
  return document;
}

class MemoryCollection {
  constructor() { this.docs = []; }
  async createIndexes() { return []; }
  async createIndex() { return 'memory'; }
  async findOne(filter, options = {}) {
    const rows = this.docs.filter((doc) => matches(doc, filter));
    if (options.sort) {
      rows.sort((a, b) => {
        for (const [key, direction] of Object.entries(options.sort)) {
          const compared = (a[key] ?? 0) > (b[key] ?? 0) ? 1 : (a[key] ?? 0) < (b[key] ?? 0) ? -1 : 0;
          if (compared) return compared * direction;
        }
        return 0;
      });
    }
    return copy(rows[0]);
  }
  async insertOne(document) {
    if (this.docs.some((doc) => same(doc._id, document._id))) {
      const error = new Error('duplicate key');
      error.code = 11000;
      throw error;
    }
    this.docs.push(copy(document));
    return { insertedId: document._id };
  }
  async findOneAndUpdate(filter, update) {
    const document = this.docs.find((doc) => matches(doc, filter));
    if (!document) return null;
    apply(document, update);
    return copy(document);
  }
  async updateOne(filter, update, options = {}) {
    let document = this.docs.find((doc) => matches(doc, filter));
    if (!document && options.upsert) {
      document = { _id: filter._id };
      apply(document, update);
      this.docs.push(document);
      return { upsertedCount: 1, modifiedCount: 0 };
    }
    if (!document) return { matchedCount: 0, modifiedCount: 0 };
    apply(document, update);
    return { matchedCount: 1, modifiedCount: 1 };
  }
}

function createFixture({ status = 'AWAITING_PAYMENT', paymentStatus = 'UNPAID', isDemo = false } = {}) {
  const dbCollections = new Map();
  const db = { collection(name) { if (!dbCollections.has(name)) dbCollections.set(name, new MemoryCollection()); return dbCollections.get(name); } };
  const customerId = new ObjectId();
  const request = {
    _id: new ObjectId(), isDemo, customerId, requestNumber: 'ECO-PAYMENT-01',
    status, paymentStatus, finalFee: 123.45, currency: 'BDT',
    statusHistory: [{ status: 'AWAITING_PAYMENT', at: new Date('2026-12-01T00:00:00Z') }],
  };
  db.collection('collectionRequests').docs.push(request);
  const calls = { create: [], retrieve: [], expire: [], construct: [] };
  let currentEvent;
  const sessions = new Map();
  const stripe = {
    checkout: { sessions: {
      async create(params, options) {
        calls.create.push({ params, options });
        const session = {
          id: `cs_test_${calls.create.length}`,
          object: 'checkout.session',
          url: `https://checkout.stripe.test/session-${calls.create.length}`,
          livemode: false,
          status: 'open',
          payment_status: 'unpaid',
          amount_total: params.line_items[0].price_data.unit_amount,
          currency: params.line_items[0].price_data.currency,
          mode: 'payment',
          metadata: params.metadata,
          payment_intent: null,
          expires_at: 1790000000,
        };
        sessions.set(session.id, session);
        return session;
      },
      async retrieve(id) { calls.retrieve.push(id); return sessions.get(id); },
      async expire(id) { calls.expire.push(id); const session = sessions.get(id); session.status = 'expired'; return session; },
    } },
    webhooks: { constructEvent(body, signature, secret) {
      calls.construct.push({ body, signature, secret });
      if (signature !== 'valid-signature') throw new Error('bad signature');
      return currentEvent;
    } },
  };
  const runTransaction = async (work) => {
    const snapshot = new Map([...dbCollections].map(([name, collection]) => [name, collection.docs.map(copy)]));
    try { return await work({}); } catch (error) {
      for (const [name, docs] of snapshot) db.collection(name).docs = docs;
      throw error;
    }
  };
  const handlers = createStripePaymentHandlers({ getDb: () => db, getStripe: () => stripe, getConfig: () => ({ frontendUrl: 'http://localhost:3000', webhookSecret: 'whsec_test', checkoutAvailable: true }), runTransaction, now: () => new Date('2026-12-24T12:00:00Z'), logger: { error() {} } });
  const req = (overrides = {}) => ({
    body: { requestNumber: request.requestNumber }, params: {},
    customerId: String(customerId), dataScope: { isDemo: { $ne: true } },
    get: (name) => name === 'stripe-signature' ? 'valid-signature' : undefined,
    ...overrides,
  });
  const res = () => ({
    statusCode: 200, headers: {},
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    json(body) { this.body = body; return this; },
  });
  function buildEvent(type, payment, extra = {}) {
    const metadata = {
      paymentId: String(payment._id),
      paymentReference: payment.paymentReference,
      requestId: String(payment.requestId),
      requestNumber: payment.requestNumber,
      customerId: String(payment.customerId),
    };
    return {
      id: extra.id || `evt_${type.replaceAll('.', '_')}_${Date.now()}_${Math.random()}`,
      type,
      created: 1798113600,
      data: { object: {
        id: payment.stripeCheckoutSessionId,
        mode: 'payment',
        livemode: false,
        metadata,
        amount_total: extra.amount ?? payment.amountMinor,
        currency: extra.currency || 'bdt',
        payment_status: extra.paymentStatus || 'paid',
        payment_intent: extra.paymentIntentId || 'pi_test_payment_1',
        status: extra.sessionStatus || 'complete',
        ...extra.payload,
      } },
    };
  }
  return {
    db, request, customerId, calls, sessions, stripe, handlers, req, res,
    setEvent(event) { currentEvent = event; }, buildEvent,
    payments() { return db.collection('payments').docs; },
  };
}

test('Stripe configuration rejects live mode and only accepts test secret keys', () => {
  assert.throws(() => stripeEnvironment({ STRIPE_MODE: 'live', STRIPE_SECRET_KEY: 'sk_live_hidden' }), /live mode is disabled/);
  assert.throws(() => stripeEnvironment({ STRIPE_MODE: 'test', STRIPE_SECRET_KEY: 'sk_live_hidden' }), /test secret key/);
  assert.equal(stripeEnvironment({ STRIPE_MODE: 'test', STRIPE_SECRET_KEY: 'sk_test_safe', STRIPE_WEBHOOK_SECRET: 'whsec_safe' }).webhookAvailable, true);
});

test('BDT amounts use integer minor units and reject unsafe values', () => {
  assert.equal(stripeAmountMinor(123.45), 12345);
  assert.throws(() => stripeAmountMinor(0), /not payable/);
  assert.throws(() => stripeAmountMinor(12.345), /supported range/);
  assert.throws(() => stripeAmountMinor(1_000_000), /supported range/);
});

test('checkout derives amount from owned final fee, stores a pending attempt, and reuses an open Session', async () => {
  const fixture = createFixture();
  const response = fixture.res();
  await fixture.handlers.createCheckoutSession(fixture.req({ body: { requestNumber: 'ECO-PAYMENT-01', amount: 1, currency: 'USD' } }), response);
  assert.equal(response.statusCode, 400);
  assert.equal(fixture.calls.create.length, 0);

  const created = fixture.res();
  await fixture.handlers.createCheckoutSession(fixture.req(), created);
  assert.equal(created.statusCode, 201, JSON.stringify(created.body));
  assert.equal(created.body.data.status, 'PENDING');
  assert.equal(fixture.calls.create[0].params.line_items[0].price_data.unit_amount, 12345);
  assert.equal(fixture.calls.create[0].params.line_items[0].price_data.currency, 'bdt');
  assert.equal(fixture.calls.create[0].params.mode, 'payment');
  assert.match(fixture.calls.create[0].params.success_url, /session_id=\{CHECKOUT_SESSION_ID\}/);
  assert.equal(fixture.calls.create[0].options.idempotencyKey, `ecocycle-checkout-${created.body.data.paymentId}`);
  assert.equal(fixture.request.paymentStatus, 'PENDING');
  assert.equal(fixture.payments()[0].amountMinor, 12345);

  const reused = fixture.res();
  await fixture.handlers.createCheckoutSession(fixture.req(), reused);
  assert.equal(reused.statusCode, 200);
  assert.equal(reused.body.data.reused, true);
  assert.equal(fixture.calls.create.length, 1);
  assert.equal(fixture.calls.retrieve.length, 1);
});

test('customer ownership and demo scope block real checkout attempts', async () => {
  const fixture = createFixture();
  const other = fixture.res();
  await fixture.handlers.createCheckoutSession(fixture.req({ customerId: String(new ObjectId()) }), other);
  assert.equal(other.statusCode, 404);
  const demo = fixture.res();
  await fixture.handlers.createCheckoutSession(fixture.req({ dataScope: { isDemo: true } }), demo);
  assert.equal(demo.statusCode, 403);
  const demoRequest = createFixture({ isDemo: true });
  const demoResource = demoRequest.res();
  await demoRequest.handlers.createCheckoutSession(demoRequest.req(), demoResource);
  assert.equal(demoResource.statusCode, 404);
});

test('missing Stripe configuration fails closed without reserving a payment attempt', async () => {
  const fixture = createFixture();
  const handlers = createStripePaymentHandlers({ getDb: () => fixture.db, getStripe: () => { throw new Error('not configured'); }, now: () => new Date('2026-12-24T12:00:00Z') });
  const response = fixture.res();
  await handlers.createCheckoutSession(fixture.req(), response);
  assert.equal(response.statusCode, 503);
  assert.equal(fixture.request.paymentStatus, 'UNPAID');
  assert.equal(fixture.payments().length, 0);
});

test('failed Checkout creation returns the request to FAILED and permits a new attempt', async () => {
  const fixture = createFixture();
  fixture.stripe.checkout.sessions.create = async () => { throw new Error('simulated Stripe outage'); };
  const first = fixture.res();
  await fixture.handlers.createCheckoutSession(fixture.req(), first);
  assert.equal(first.statusCode, 502);
  assert.equal(fixture.request.paymentStatus, 'FAILED');
  assert.equal(fixture.request.activePaymentAttemptId, undefined);
  assert.equal(fixture.payments()[0].status, 'FAILED');
  fixture.stripe.checkout.sessions.create = async (params) => ({
    id: 'cs_test_retry', url: 'https://checkout.stripe.test/retry', livemode: false,
    status: 'open', mode: 'payment', amount_total: params.line_items[0].price_data.unit_amount,
    currency: 'bdt', payment_status: 'unpaid', metadata: params.metadata,
  });
  const second = fixture.res();
  await fixture.handlers.createCheckoutSession(fixture.req(), second);
  assert.equal(second.statusCode, 201);
  assert.equal(fixture.payments().length, 2);
  assert.equal(fixture.payments()[1].attemptNumber, 2);
});

test('verified paid event updates payment and request atomically; duplicate event is idempotent', async () => {
  const fixture = createFixture();
  const response = fixture.res();
  await fixture.handlers.createCheckoutSession(fixture.req(), response);
  const payment = fixture.payments()[0];
  const event = fixture.buildEvent('checkout.session.completed', payment, { id: 'evt_paid_once' });
  const result = await fixture.handlers.processStripeEvent(event);
  assert.equal(result.transitioned, true);
  assert.equal(fixture.request.status, 'PAID');
  assert.equal(fixture.request.paymentStatus, 'PAID');
  assert.equal(fixture.request.activePaymentAttemptId, undefined);
  assert.equal(fixture.payments()[0].status, 'PAID');
  assert.ok(fixture.payments()[0].verifiedAt instanceof Date);
  assert.deepEqual(fixture.request.statusHistory.at(-1), {
    previousStatus: 'AWAITING_PAYMENT', status: 'PAID', at: fixture.payments()[0].verifiedAt, actorId: 'stripe-webhook',
  });
  assert.deepEqual(await fixture.handlers.processStripeEvent(event), { duplicate: true });
  assert.equal(fixture.request.statusHistory.length, 2);
});

test('Stripe amount mismatch is rejected without changing the request or payment', async () => {
  const fixture = createFixture();
  await fixture.handlers.createCheckoutSession(fixture.req(), fixture.res());
  const event = fixture.buildEvent('checkout.session.completed', fixture.payments()[0], { id: 'evt_bad_amount', amount: 1 });
  await assert.rejects(fixture.handlers.processStripeEvent(event), /amount or currency/);
  assert.equal(fixture.request.status, 'AWAITING_PAYMENT');
  assert.equal(fixture.request.paymentStatus, 'PENDING');
  assert.equal(fixture.payments()[0].status, 'PENDING');
  assert.equal(fixture.db.collection('stripeWebhookEvents').docs.length, 0);
});

test('expired Checkout marks only its active attempt failed and supports a retry', async () => {
  const fixture = createFixture();
  await fixture.handlers.createCheckoutSession(fixture.req(), fixture.res());
  const event = fixture.buildEvent('checkout.session.expired', fixture.payments()[0], { id: 'evt_expired', paymentStatus: 'unpaid', sessionStatus: 'expired' });
  await fixture.handlers.processStripeEvent(event);
  assert.equal(fixture.request.paymentStatus, 'FAILED');
  assert.equal(fixture.payments()[0].status, 'FAILED');
  const retried = fixture.res();
  await fixture.handlers.createCheckoutSession(fixture.req(), retried);
  assert.equal(retried.statusCode, 201);
  assert.equal(fixture.payments().length, 2);
});

test('raw webhook rejects missing body and invalid signatures before processing events', async () => {
  const fixture = createFixture();
  const previous = process.env.STRIPE_WEBHOOK_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_fixture';
  try {
    const nonRaw = fixture.res();
    await fixture.handlers.stripeWebhook(fixture.req({ body: { type: 'checkout.session.completed' } }), nonRaw);
    assert.equal(nonRaw.statusCode, 400);
    const invalid = fixture.res();
    await fixture.handlers.stripeWebhook(fixture.req({ body: Buffer.from('{}'), get: () => 'invalid-signature' }), invalid);
    assert.equal(invalid.statusCode, 400);
    assert.equal(fixture.db.collection('stripeWebhookEvents').docs.length, 0);
  } finally {
    if (previous === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = previous;
  }
});
