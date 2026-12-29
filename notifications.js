import mongoose from 'mongoose';
import { z } from 'zod';
import { identifiers } from './identifiers.js';
import { deliverNotificationEmails } from './email-notifications.js';

export const notificationTypes = [
  'REQUEST_SUBMITTED', 'REQUEST_APPROVED', 'REQUEST_REJECTED',
  'OPERATOR_ASSIGNED', 'OPERATOR_ASSIGNMENT_CHANGED', 'PICKUP_SCHEDULED',
  'PICKUP_RESCHEDULED', 'PICKUP_CANCELLED', 'COLLECTION_COMPLETED',
  'PAYMENT_STATUS_UPDATED', 'RECYCLING_AVAILABLE', 'CUSTOMER_REGISTERED',
  'OPERATIONAL_ATTENTION',
];

export const notificationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
}).strict();

const objectIdSchema = z.string().regex(/^[a-f\d]{24}$/i);
let indexPromise;

export async function ensureNotificationIndexes(collection) {
  indexPromise ??= collection.createIndexes([
    {
      key: { recipientId: 1, recipientRole: 1, isDemo: 1, createdAt: -1, _id: -1 },
      name: 'notification_recipient_history',
    },
    {
      key: { recipientId: 1, recipientRole: 1, isDemo: 1, isRead: 1 },
      name: 'notification_unread_count',
    },
    {
      key: { demoKey: 1 }, name: 'unique_demo_notification_key', unique: true,
      partialFilterExpression: { isDemo: true, demoKey: { $type: 'string' } },
    },
    {
      key: { recipientId: 1, eventKey: 1 }, name: 'unique_notification_event', unique: true,
      partialFilterExpression: { eventKey: { $type: 'string' } },
    },
  ]).catch((error) => {
    indexPromise = undefined;
    throw error;
  });
  await indexPromise;
}

export function notificationUserId(value) {
  return mongoose.isObjectIdOrHexString(value) ? new mongoose.Types.ObjectId(value) : String(value);
}

export function makeNotification({ recipientId, recipientRole, title, message, type, request, isDemo = false, createdAt = new Date(), eventKey, demoKey }) {
  return {
    recipientId: notificationUserId(recipientId), recipientRole, title, message, type,
    relatedRequestId: request?._id,
    ...(request?.requestNumber ? { relatedRequestNumber: request.requestNumber } : {}),
    isRead: false, createdAt, isDemo: isDemo === true,
    ...(eventKey ? { eventKey } : {}),
    ...(demoKey ? { demoKey } : {}),
  };
}

export async function createNotifications(db, notifications) {
  if (!notifications.length) return;
  let collection;
  try {
    collection = db.collection('notifications');
    if (typeof collection.createIndexes !== 'function' || typeof collection.bulkWrite !== 'function') return;
    await ensureNotificationIndexes(collection);
    await collection.bulkWrite(notifications.map((notification) => {
      const key = notification.demoKey ? { demoKey: notification.demoKey } : notification.eventKey ? { recipientId: notification.recipientId, eventKey: notification.eventKey } : null;
      if (key) return { updateOne: { filter: key, update: { $setOnInsert: notification }, upsert: true } };
      return { insertOne: { document: notification } };
    }), { ordered: false });
  } catch (error) {
    console.error('Notification persistence failed', { errorType: error.name });
  }
}

export async function notifyRecipients(db, recipients, event, { emailDispatcher = deliverNotificationEmails, emailOptions } = {}) {
  const unique = new Map();
  for (const recipient of recipients) {
    if (!recipient?.id || !['customer', 'operator', 'admin'].includes(recipient.role)) continue;
    const key = `${recipient.role}:${String(recipient.id)}`;
    if (unique.has(key)) continue;
    unique.set(key, makeNotification({
      recipientId: recipient.id,
      recipientRole: recipient.role,
      title: event.title,
      message: event.message,
      type: event.type,
      request: event.request,
      isDemo: event.isDemo,
      createdAt: event.createdAt,
      eventKey: `${event.eventKey}:${key}`,
    }));
  }
  await createNotifications(db, [...unique.values()]);
  try {
    await emailDispatcher(db, [...unique.values()].map((notification) => ({ id: notification.recipientId, role: notification.recipientRole })), event, emailOptions);
  } catch (error) {
    console.error('Transactional email dispatch failed', { errorType: error?.name || 'UnknownError', eventType: event.type });
  }
}

export async function notifyAdministrators(db, event) {
  try {
    const users = db.collection('user');
    if (typeof users.find !== 'function') return;
    const admins = await users.find({
      role: 'admin', active: { $ne: false }, banned: { $ne: true }, isDemo: { $ne: true },
    }, { projection: { _id: 1 } }).toArray();
    await notifyRecipients(db, admins.map((admin) => ({ id: admin._id, role: 'admin' })), event);
  } catch (error) {
    console.error('Administrator notification delivery failed', { errorType: error.name });
  }
}

export function requestRecipient(request, role) {
  if (role === 'customer') return request?.customerId ? { id: request.customerId, role } : null;
  if (role === 'operator') return request?.operator?.id ? { id: request.operator.id, role } : null;
  return null;
}

function ownerFilter(req) {
  return {
    recipientId: { $in: identifiers(req.authUserId) },
    recipientRole: req.authRole,
    // Admin notifications belong to the authenticated account, not to the
    // currently selected operational dataset. Legacy Admin notices may not
    // have an isDemo marker, so keep them visible in either Admin view.
    ...(req.authRole === 'admin' ? {} : { isDemo: req.dataScope.isDemo }),
  };
}

async function ensureNotificationReadIndexes(collection) {
  // The local `test` database is intentionally read-only. Its existing
  // indexes are sufficient for reads; do not create indexes from GET routes.
  if (mongoose.connection.db?.databaseName === 'test') return;
  await ensureNotificationIndexes(collection);
}

function privateResponse(res, data) {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data });
}

function notificationResponse(record) {
  return {
    id: String(record._id), title: record.title, message: record.message,
    type: record.type, isRead: record.isRead === true, createdAt: record.createdAt,
    isDemo: record.isDemo === true,
    ...(record.relatedRequestNumber ? { relatedRequestNumber: record.relatedRequestNumber } : {}),
  };
}

export async function listNotifications(req, res) {
  const parsed = notificationQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Invalid notification pagination.' });
  const { page, pageSize } = parsed.data;
  const collection = mongoose.connection.db.collection('notifications');
  await ensureNotificationReadIndexes(collection);
  const owner = ownerFilter(req);
  const [notifications, total, unreadCount] = await Promise.all([
    collection.find(owner, { projection: { title: 1, message: 1, type: 1, isRead: 1, createdAt: 1, relatedRequestNumber: 1, isDemo: 1 } })
      .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * pageSize).limit(pageSize).toArray(),
    collection.countDocuments(owner),
    collection.countDocuments({ ...owner, isRead: false }),
  ]);
  return privateResponse(res, {
    notifications: notifications.map(notificationResponse), page, pageSize, total,
    totalPages: Math.ceil(total / pageSize), unreadCount,
  });
}

export async function unreadNotificationCount(req, res) {
  if (!z.object({}).strict().safeParse(req.query).success)
    return res.status(400).json({ success: false, message: 'Unread count does not accept query parameters.' });
  const collection = mongoose.connection.db.collection('notifications');
  await ensureNotificationReadIndexes(collection);
  const unreadCount = await collection.countDocuments({ ...ownerFilter(req), isRead: false });
  return privateResponse(res, { unreadCount });
}

export async function markNotificationRead(req, res) {
  const parsed = objectIdSchema.safeParse(req.params.notificationId);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Invalid notification ID.' });
  if (!z.object({}).strict().safeParse(req.query).success)
    return res.status(400).json({ success: false, message: 'Read action does not accept query parameters.' });
  if (!z.object({}).strict().safeParse(req.body ?? {}).success)
    return res.status(400).json({ success: false, message: 'Read action does not accept fields.' });
  const collection = mongoose.connection.db.collection('notifications');
  const filter = { ...ownerFilter(req), _id: new mongoose.Types.ObjectId(parsed.data) };
  const notification = await collection.findOneAndUpdate(filter, { $set: { isRead: true, readAt: new Date() } }, { returnDocument: 'after' });
  if (!notification) return res.status(404).json({ success: false, message: 'Notification not found.' });
  return privateResponse(res, { notification: notificationResponse(notification) });
}

export async function markAllNotificationsRead(req, res) {
  if (!z.object({}).strict().safeParse(req.query).success)
    return res.status(400).json({ success: false, message: 'Read action does not accept query parameters.' });
  if (!z.object({}).strict().safeParse(req.body ?? {}).success)
    return res.status(400).json({ success: false, message: 'Read action does not accept fields.' });
  const collection = mongoose.connection.db.collection('notifications');
  const result = await collection.updateMany({ ...ownerFilter(req), isRead: false }, { $set: { isRead: true, readAt: new Date() } });
  return privateResponse(res, { updatedCount: result.modifiedCount });
}

export async function deleteNotification(req, res) {
  const parsed = objectIdSchema.safeParse(req.params.notificationId);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Invalid notification ID.' });
  if (!z.object({}).strict().safeParse(req.query).success)
    return res.status(400).json({ success: false, message: 'Delete action does not accept query parameters.' });
  const result = await mongoose.connection.db.collection('notifications').deleteOne({
    ...ownerFilter(req), _id: new mongoose.Types.ObjectId(parsed.data),
  });
  if (!result.deletedCount) return res.status(404).json({ success: false, message: 'Notification not found.' });
  return privateResponse(res, { deleted: true });
}

export function notificationRouteHandlers() {
  return { listNotifications, unreadNotificationCount, markNotificationRead, markAllNotificationsRead, deleteNotification };
}
