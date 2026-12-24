import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverNotificationEmails, emailEnvironment } from './email-notifications.js';
import { renderNotificationEmail } from './email-templates.js';

function same(left, right) {
  if (left && typeof left.toHexString === 'function' || right && typeof right.toHexString === 'function') return String(left) === String(right);
  return left === right;
}

function matches(document, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return expected.some((part) => matches(document, part));
    const actual = document[key];
    if (expected && typeof expected === 'object' && typeof expected.toHexString !== 'function' && !(expected instanceof Date)) {
      return Object.entries(expected).every(([operator, value]) => {
        if (operator === '$in') return value.some((candidate) => same(actual, candidate));
        if (operator === '$ne') return !same(actual, value);
        if (operator === '$lt') return actual < value;
        return false;
      });
    }
    return same(actual, expected);
  });
}

class Collection {
  constructor() { this.docs = []; this.indexes = []; }
  async createIndexes(indexes) { this.indexes.push(...indexes); return indexes.map(({ name }) => name); }
  async findOne(filter) { return this.docs.find((item) => matches(item, filter)) || null; }
  async insertOne(record) {
    if (this.docs.some((item) => item._id === record._id)) { const error = new Error('duplicate'); error.code = 11000; throw error; }
    this.docs.push({ ...record });
    return { insertedId: record._id };
  }
  async findOneAndUpdate(filter, update) {
    const record = this.docs.find((item) => matches(item, filter));
    if (!record) return null;
    Object.assign(record, update.$set || {});
    for (const [key, value] of Object.entries(update.$inc || {})) record[key] = (record[key] || 0) + value;
    for (const key of Object.keys(update.$unset || {})) delete record[key];
    return { ...record };
  }
  async updateOne(filter, update) {
    const record = this.docs.find((item) => matches(item, filter));
    if (!record) return { matchedCount: 0 };
    Object.assign(record, update.$set || {});
    for (const key of Object.keys(update.$unset || {})) delete record[key];
    return { matchedCount: 1, modifiedCount: 1 };
  }
}

function fixture() {
  const users = new Collection();
  const logs = new Collection();
  users.docs.push(
    { _id: 'customer-1', role: 'customer', name: 'Mina', email: 'mina@example.test', active: true },
    { _id: 'operator-1', role: 'operator', name: 'Rafi', email: 'rafi@example.test', active: true },
    { _id: 'admin-1', role: 'admin', name: 'Admin', email: 'admin@example.test', active: true },
    { _id: 'inactive-admin', role: 'admin', name: 'Inactive', email: 'inactive@example.test', active: false },
  );
  const db = { collection(name) { return name === 'user' ? users : logs; } };
  const sent = [];
  const getClient = () => ({ emails: { async send(message, options) { sent.push({ message, options }); return { data: { id: `email-${sent.length}` }, error: null }; } } });
  const event = { eventKey: 'collection-completed:req-1:123', type: 'COLLECTION_COMPLETED', title: 'Pickup collected', message: 'Pickup ECO-12 has been collected.', request: { _id: 'request-1' } };
  return { db, users, logs, sent, getClient, event };
}

test('email configuration requires only backend Resend key and sender', () => {
  assert.deepEqual(emailEnvironment({}), { apiKey: '', from: '', frontendUrl: 'http://localhost:3000', configured: false });
  assert.equal(emailEnvironment({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'EcoCycle <hello@example.test>' }).configured, true);
});

test('responsive role template escapes event text and uses role dashboard link', () => {
  const template = renderNotificationEmail({ recipientName: '<Mina>', title: '<Paid>', message: 'Payment & collected', role: 'operator', frontendUrl: 'https://eco.example' });
  assert.match(template.html, /&lt;Mina&gt;/);
  assert.match(template.html, /&lt;Paid&gt;/);
  assert.match(template.html, /max-width:600px/);
  assert.match(template.html, /https:\/\/eco\.example\/operator\/notifications/);
  assert.match(template.text, /Payment & collected/);
});

test('sends only to active role-matching users and does not duplicate completed event emails', async () => {
  const f = fixture();
  const recipients = [
    { id: 'customer-1', role: 'customer' }, { id: 'customer-1', role: 'customer' },
    { id: 'operator-1', role: 'operator' }, { id: 'admin-1', role: 'admin' }, { id: 'inactive-admin', role: 'admin' },
    { id: 'customer-1', role: 'admin' },
  ];
  const options = { env: { RESEND_API_KEY: 're_test', EMAIL_FROM: 'EcoCycle <hello@example.test>' }, getClient: f.getClient, now: () => new Date('2026-01-01T00:00:00Z'), logger: { error() {} } };
  await deliverNotificationEmails(f.db, recipients, f.event, options);
  await deliverNotificationEmails(f.db, recipients, f.event, options);
  assert.equal(f.sent.length, 3);
  assert.deepEqual(f.sent.map(({ message }) => message.to[0]).sort(), ['admin@example.test', 'mina@example.test', 'rafi@example.test']);
  assert.equal(new Set(f.sent.map(({ options: sendOptions }) => sendOptions.idempotencyKey)).size, 3);
  assert.equal(f.logs.docs.filter((record) => record.status === 'sent' && record.providerEmailId).length, 3);
  assert.equal(f.logs.docs.length, 5);
});

test('records provider failure and retries with the same idempotency key without throwing', async () => {
  const f = fixture();
  const keys = [];
  let fail = true;
  const options = { env: { RESEND_API_KEY: 're_test', EMAIL_FROM: 'EcoCycle <hello@example.test>' }, getClient: () => ({ emails: { async send(_message, sendOptions) { keys.push(sendOptions.idempotencyKey); return fail ? { data: null, error: { name: 'ResendError', message: 'do not persist provider details' } } : { data: { id: 'resend-1' }, error: null }; } } }), now: () => new Date('2026-01-01T00:00:00Z'), logger: { error() {} } };
  await assert.doesNotReject(deliverNotificationEmails(f.db, [{ id: 'customer-1', role: 'customer' }], f.event, options));
  assert.equal(f.logs.docs[0].status, 'failed');
  assert.equal(f.logs.docs[0].failureCode, 'ResendError');
  assert.equal(f.logs.docs[0].recipientAddress, undefined);
  fail = false;
  await deliverNotificationEmails(f.db, [{ id: 'customer-1', role: 'customer' }], f.event, options);
  assert.equal(f.logs.docs[0].status, 'sent', JSON.stringify(f.logs.docs[0]));
  assert.equal(f.logs.docs[0].attempts, 2);
  assert.equal(keys[0], keys[1]);
});

test('ambiguous network failure is not automatically retried as a possible duplicate', async () => {
  const f = fixture();
  let calls = 0;
  await deliverNotificationEmails(f.db, [{ id: 'customer-1', role: 'customer' }], f.event, {
    env: { RESEND_API_KEY: 're_test', EMAIL_FROM: 'EcoCycle <hello@example.test>' },
    getClient: () => ({ emails: { async send() { calls += 1; throw new Error('network disconnected'); } } }),
    logger: { error() {} },
  });
  await deliverNotificationEmails(f.db, [{ id: 'customer-1', role: 'customer' }], f.event, {
    env: { RESEND_API_KEY: 're_test', EMAIL_FROM: 'EcoCycle <hello@example.test>' },
    getClient: f.getClient,
    logger: { error() {} },
  });
  assert.equal(calls, 1);
  assert.equal(f.logs.docs[0].status, 'unknown');
});

test('demo events are never sent or logged; missing provider config is recorded as skipped', async () => {
  const f = fixture();
  await deliverNotificationEmails(f.db, [{ id: 'customer-1', role: 'customer' }], { ...f.event, isDemo: true }, { logger: { error() {} } });
  assert.equal(f.logs.docs.length, 0);
  await deliverNotificationEmails(f.db, [{ id: 'customer-1', role: 'customer' }], f.event, { env: {}, getClient: f.getClient, logger: { error() {} } });
  assert.equal(f.logs.docs[0].status, 'skipped');
  assert.equal(f.logs.docs[0].failureCode, 'EMAIL_NOT_CONFIGURED');
  assert.equal(f.sent.length, 0);
});
