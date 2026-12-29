import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  deleteNotification,
  ensureNotificationIndexes,
  listNotifications,
  makeNotification,
  markAllNotificationsRead,
  markNotificationRead,
  notificationQuerySchema,
  notificationUserId,
  notifyRecipients,
  unreadNotificationCount,
} from './notifications.js';

function response() {
  return {
    code: 200,
    headers: {},
    status(code) { this.code = code; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    json(data) { this.data = data; return this; },
  };
}

test('notification documents use MongoDB user references and stable metadata', () => {
  const userId = '507f1f77bcf86cd799439011';
  const requestId = new mongoose.Types.ObjectId();
  const createdAt = new Date('2026-12-24T00:00:00Z');
  const notification = makeNotification({
    recipientId: userId, recipientRole: 'customer', title: 'Pickup approved',
    message: 'Your pickup is approved.', type: 'REQUEST_APPROVED',
    request: { _id: requestId, requestNumber: 'ECO-123' }, isDemo: false,
    createdAt, eventKey: 'approve:123',
  });
  assert.ok(notification.recipientId instanceof mongoose.Types.ObjectId);
  assert.equal(String(notification.recipientId), userId);
  assert.equal(notification.relatedRequestId, requestId);
  assert.equal(notification.relatedRequestNumber, 'ECO-123');
  assert.equal(notification.isRead, false);
  assert.equal(notification.isDemo, false);
  assert.equal(notification.createdAt, createdAt);
  assert.equal(String(notificationUserId('legacy-user-id')), 'legacy-user-id');
});

test('successful notification event dispatch also queues role-scoped transactional email', async () => {
  const calls = [];
  const notifications = {
    async createIndexes() { return []; },
    async bulkWrite(operations) { calls.push({ kind: 'in-app', operations }); },
  };
  const db = { collection(name) { assert.equal(name, 'notifications'); return notifications; } };
  const event = { type: 'OPERATOR_ASSIGNED', title: 'New pickup assigned', message: 'A pickup was assigned.', eventKey: 'assignment:request-123', request: { requestNumber: 'ECO-123' } };
  await notifyRecipients(db, [{ id: 'operator-123', role: 'operator' }], event, {
    emailDispatcher: async (_db, recipients, deliveredEvent) => calls.push({ kind: 'email', recipients, event: deliveredEvent }),
  });
  assert.deepEqual(calls.map((call) => call.kind), ['in-app', 'email']);
  assert.deepEqual(calls[1].recipients, [{ id: 'operator-123', role: 'operator' }]);
  assert.equal(calls[1].event.eventKey, event.eventKey);
});

test('notification pagination is bounded and rejects unsupported query parameters', () => {
  assert.deepEqual(notificationQuerySchema.parse({}), { page: 1, pageSize: 20 });
  assert.deepEqual(notificationQuerySchema.parse({ page: '2', pageSize: '10' }), { page: 2, pageSize: 10 });
  for (const query of [{ page: 0 }, { pageSize: 51 }, { recipientId: 'another-user' }, { unread: 'false' }]) {
    assert.equal(notificationQuerySchema.safeParse(query).success, false);
  }
});

test('notification reads and mutations scope every query to identity, role, and dataset', async (t) => {
  const previousDb = mongoose.connection.db;
  const previousState = mongoose.connection.readyState;
  const id = new mongoose.Types.ObjectId();
  const notifications = [
    { _id: id, recipientId: 'customer-a', recipientRole: 'customer', isDemo: false, title: 'Owned unread', message: 'A pickup changed.', type: 'PICKUP_SCHEDULED', isRead: false, createdAt: new Date('2026-12-24T01:00:00Z'), relatedRequestNumber: 'ECO-1' },
    { _id: new mongoose.Types.ObjectId(), recipientId: 'customer-b', recipientRole: 'customer', isDemo: { $ne: true }, title: 'Private', message: 'Other user.', type: 'REQUEST_SUBMITTED', isRead: false, createdAt: new Date() },
    { _id: new mongoose.Types.ObjectId(), recipientId: 'customer-a', recipientRole: 'operator', isDemo: { $ne: true }, title: 'Wrong role', message: 'Other role.', type: 'OPERATOR_ASSIGNED', isRead: false, createdAt: new Date() },
    { _id: new mongoose.Types.ObjectId(), recipientId: 'customer-a', recipientRole: 'customer', isDemo: true, title: 'Demo', message: 'Different dataset.', type: 'REQUEST_SUBMITTED', isRead: false, createdAt: new Date() },
  ];
  const matches = (record, filter) => {
    if (filter._id && String(record._id) !== String(filter._id)) return false;
    if (filter.recipientId && !filter.recipientId.$in.includes(record.recipientId)) return false;
    if (filter.recipientRole && record.recipientRole !== filter.recipientRole) return false;
    if (filter.isDemo === true && record.isDemo !== true) return false;
    if (filter.isDemo && typeof filter.isDemo === 'object' && '$ne' in filter.isDemo && record.isDemo === filter.isDemo.$ne) return false;
    if (filter.isRead !== undefined && record.isRead !== filter.isRead) return false;
    return true;
  };
  const collection = {
    async createIndexes() { return []; },
    find(filter, { projection }) {
      return {
        sort() { return this; },
        skip(value) { this.offset = value; return this; },
        limit(value) { this.maximum = value; return this; },
        async toArray() {
          return notifications.filter((record) => matches(record, filter))
            .slice(this.offset ?? 0, (this.offset ?? 0) + (this.maximum ?? Infinity))
            .map((record) => Object.fromEntries(Object.entries(record).filter(([key]) => key === '_id' || projection[key] === 1)));
        },
      };
    },
    async countDocuments(filter) { return notifications.filter((record) => matches(record, filter)).length; },
    async findOneAndUpdate(filter, update) {
      const record = notifications.find((candidate) => matches(candidate, filter));
      if (!record) return null;
      Object.assign(record, update.$set);
      return record;
    },
    async updateMany(filter, update) {
      const found = notifications.filter((record) => matches(record, filter));
      for (const record of found) Object.assign(record, update.$set);
      return { modifiedCount: found.length };
    },
    async deleteOne(filter) {
      const index = notifications.findIndex((record) => matches(record, filter));
      if (index < 0) return { deletedCount: 0 };
      notifications.splice(index, 1);
      return { deletedCount: 1 };
    },
  };
  mongoose.connection.db = { collection(name) { assert.equal(name, 'notifications'); return collection; } };
  mongoose.connection.readyState = 1;
  t.after(() => { mongoose.connection.db = previousDb; mongoose.connection.readyState = previousState; });
  await ensureNotificationIndexes(collection);

  const req = {
    authUserId: 'customer-a', authRole: 'customer',
    dataScope: { isDemo: { $ne: true } },
    query: { page: '1', pageSize: '1' }, body: {},
    params: { notificationId: String(id) },
  };
  const mutation = { ...req, query: {} };
  const list = response();
  await listNotifications(req, list);
  assert.equal(list.headers['Cache-Control'], 'private, no-store');
  assert.equal(list.data.data.total, 1);
  assert.equal(list.data.data.unreadCount, 1);
  assert.equal(list.data.data.notifications[0].title, 'Owned unread');
  assert.equal(list.data.data.notifications[0].recipientId, undefined);

  const count = response();
  await unreadNotificationCount(mutation, count);
  assert.equal(count.data.data.unreadCount, 1);

  const marked = response();
  await markNotificationRead(mutation, marked);
  assert.equal(marked.data.data.notification.isRead, true);
  assert.equal(marked.data.data.notification.id, String(id));

  const markAll = response();
  notifications.find((record) => String(record._id) === String(id)).isRead = false;
  await markAllNotificationsRead(mutation, markAll);
  assert.equal(markAll.data.data.updatedCount, 1);
  assert.equal(notifications.find((record) => String(record._id) === String(id)).isRead, true);

  const crossUser = response();
  await deleteNotification({ ...mutation, params: { notificationId: String(notifications[1]._id) } }, crossUser);
  assert.equal(crossUser.code, 404);
  assert.equal(notifications.length, 4);

  const malformed = response();
  await markNotificationRead({ ...mutation, params: { notificationId: 'bad-id' } }, malformed);
  assert.equal(malformed.code, 400);

  const removed = response();
  await deleteNotification(mutation, removed);
  assert.deepEqual(removed.data.data, { deleted: true });
  assert.equal(notifications.length, 3);
});

test('Admin notification history includes legacy records across datasets without creating test DB indexes', async (t) => {
  const previousDb = mongoose.connection.db;
  const previousState = mongoose.connection.readyState;
  const notifications = [
    { _id: new mongoose.Types.ObjectId(), recipientId: 'admin-a', recipientRole: 'admin', isDemo: false, title: 'Existing notice', message: 'A legacy Admin notice.', type: 'CUSTOMER_REGISTERED', isRead: false, createdAt: new Date() },
    { _id: new mongoose.Types.ObjectId(), recipientId: 'admin-a', recipientRole: 'admin', isDemo: true, title: 'Demo notice', message: 'A demo Admin notice.', type: 'REQUEST_SUBMITTED', isRead: false, createdAt: new Date() },
    { _id: new mongoose.Types.ObjectId(), recipientId: 'admin-b', recipientRole: 'admin', isDemo: false, title: 'Private notice', message: 'Another Admin notice.', type: 'CUSTOMER_REGISTERED', isRead: false, createdAt: new Date() },
  ];
  let indexCalls = 0;
  const matches = (record, filter) =>
    filter.recipientId.$in.includes(record.recipientId) &&
    record.recipientRole === filter.recipientRole &&
    (filter.isDemo === undefined || record.isDemo === filter.isDemo);
  const collection = {
    async createIndexes() { indexCalls += 1; return []; },
    find(filter, { projection }) {
      return {
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        async toArray() {
          return notifications.filter((record) => matches(record, filter))
            .map((record) => Object.fromEntries(Object.entries(record).filter(([key]) => key === '_id' || projection[key] === 1)));
        },
      };
    },
    async countDocuments(filter) { return notifications.filter((record) => matches(record, filter)).length; },
  };
  mongoose.connection.db = { databaseName: 'test', collection(name) { assert.equal(name, 'notifications'); return collection; } };
  mongoose.connection.readyState = 1;
  t.after(() => { mongoose.connection.db = previousDb; mongoose.connection.readyState = previousState; });

  const result = response();
  await listNotifications({
    authUserId: 'admin-a', authRole: 'admin', dataScope: { isDemo: true },
    query: {},
  }, result);
  assert.equal(result.data.data.total, 2);
  assert.deepEqual(new Set(result.data.data.notifications.map((item) => item.title)), new Set(['Existing notice', 'Demo notice']));
  assert.equal(indexCalls, 0);
});
