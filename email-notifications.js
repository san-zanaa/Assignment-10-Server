import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { Resend } from 'resend';
import { identifiers } from './identifiers.js';
import { renderNotificationEmail } from './email-templates.js';

const indexPromises = new WeakMap();
let client;

export function emailEnvironment(env = process.env) {
  const apiKey = env.RESEND_API_KEY?.trim() || '';
  const from = env.EMAIL_FROM?.trim() || '';
  const frontendUrl = (env.FRONTEND_URL || env.CLIENT_URL || 'http://localhost:3000').trim();
  return { apiKey, from, frontendUrl, configured: Boolean(apiKey && from) };
}

function resendClient(apiKey) {
  if (!client || client.apiKey !== apiKey) client = { apiKey, instance: new Resend(apiKey) };
  return client.instance;
}

export async function ensureEmailDeliveryIndexes(collection) {
  let pending = indexPromises.get(collection);
  if (!pending) {
    pending = collection.createIndexes([
    { key: { recipientId: 1, eventKey: 1 }, name: 'unique_email_notification_event', unique: true },
    { key: { status: 1, updatedAt: 1 }, name: 'email_delivery_status_retry' },
    { key: { createdAt: -1 }, name: 'email_delivery_history' },
    ]).catch((error) => { indexPromises.delete(collection); throw error; });
    indexPromises.set(collection, pending);
  }
  await pending;
}

function deliveryKey(eventKey, recipientId, role) {
  return createHash('sha256').update(`${eventKey}\0${role}\0${String(recipientId)}`).digest('hex');
}

function errorCode(error) {
  if (typeof error?.name === 'string' && /^[A-Za-z0-9_-]{1,60}$/.test(error.name)) return error.name;
  if (typeof error?.statusCode === 'number') return `HTTP_${error.statusCode}`;
  return 'RESEND_DELIVERY_FAILED';
}

async function withDeliveryTimeout(promise, timeoutMs = 5_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('EMAIL_DELIVERY_TIMEOUT')), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function userFor(db, recipient) {
  const role = recipient.role;
  return db.collection('user').findOne({
    _id: { $in: identifiers(recipient.id) }, role,
    active: { $ne: false }, banned: { $ne: true }, isDemo: { $ne: true },
  }, { projection: { name: 1, email: 1, role: 1, active: 1, banned: 1, isDemo: 1 } });
}

async function claimDelivery(collection, record, now) {
  try {
    await collection.insertOne({ ...record, status: 'processing', attempts: 1, createdAt: now, updatedAt: now });
    return { claimed: true, attempts: 1 };
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }
  const updated = await collection.findOneAndUpdate(
    { _id: record._id, status: { $in: ['failed', 'skipped'] } },
    { $set: { status: 'processing', updatedAt: now }, $inc: { attempts: 1 } },
    { returnDocument: 'after' },
  );
  return updated ? { claimed: true, attempts: updated.attempts } : { claimed: false };
}

export async function deliverNotificationEmails(db, recipients, event, {
  env = process.env,
  getClient = resendClient,
  now = () => new Date(),
  logger = console,
} = {}) {
  if (event.isDemo === true || typeof event.eventKey !== 'string' || !event.eventKey) return;
  const config = emailEnvironment(env);
  const logs = db.collection('emailDeliveryLogs');
  await ensureEmailDeliveryIndexes(logs);
  const unique = new Map();
  for (const recipient of recipients) {
    if (!recipient?.id || !['customer', 'operator', 'admin'].includes(recipient.role)) continue;
    unique.set(`${recipient.role}:${String(recipient.id)}`, recipient);
  }
  await Promise.all([...unique.values()].map(async (recipient) => {
    const recordId = deliveryKey(event.eventKey, recipient.id, recipient.role);
    const record = {
      _id: recordId,
      recipientId: mongoose.isObjectIdOrHexString(recipient.id) ? new mongoose.Types.ObjectId(recipient.id) : String(recipient.id),
      recipientRole: recipient.role,
      eventKey: event.eventKey,
      eventType: event.type,
      ...(event.request?._id ? { relatedRequestId: event.request._id } : {}),
    };
    const at = now();
    let claimed;
    try { claimed = await claimDelivery(logs, record, at); }
    catch (error) { logger.error('Email delivery log reservation failed', { errorType: errorCode(error) }); return; }
    if (!claimed?.claimed) return;
    if (!config.configured) {
      await logs.updateOne({ _id: recordId, status: 'processing' }, { $set: { status: 'skipped', failureCode: 'EMAIL_NOT_CONFIGURED', updatedAt: now() } });
      return;
    }
    try {
      const user = await userFor(db, recipient);
      if (!user || typeof user.email !== 'string' || !user.email.trim()) {
        await logs.updateOne({ _id: recordId, status: 'processing' }, { $set: { status: 'skipped', failureCode: 'RECIPIENT_UNAVAILABLE', updatedAt: now() } });
        return;
      }
      const template = renderNotificationEmail({ recipientName: user.name, title: event.title, message: event.message, role: recipient.role, frontendUrl: config.frontendUrl });
      const response = await withDeliveryTimeout(getClient(config.apiKey).emails.send({
        from: config.from,
        to: [user.email.trim()],
        subject: String(event.title).slice(0, 180),
        html: template.html,
        text: template.text,
      }, { idempotencyKey: `ecocycle/${recordId}` }));
      if (response?.error) {
        const status = Number(response.error.statusCode);
        await logs.updateOne({ _id: recordId, status: 'processing' }, { $set: { status: status >= 500 ? 'unknown' : 'failed', provider: 'resend', failureCode: errorCode(response.error), updatedAt: now() } });
        logger.error('Transactional email delivery failed', { errorType: errorCode(response.error), eventType: event.type, recipientRole: recipient.role });
        return;
      }
      await logs.updateOne({ _id: recordId, status: 'processing' }, { $set: { status: 'sent', provider: 'resend', providerEmailId: response?.data?.id, sentAt: now(), updatedAt: now() }, $unset: { failureCode: '' } });
    } catch (error) {
      try {
        await logs.updateOne({ _id: recordId, status: 'processing' }, { $set: { status: 'unknown', provider: 'resend', failureCode: 'DELIVERY_OUTCOME_UNKNOWN', updatedAt: now() } });
      } catch (logError) {
        logger.error('Email delivery failure could not be logged', { errorType: errorCode(logError) });
      }
      logger.error('Transactional email delivery failed', { errorType: errorCode(error), eventType: event.type, recipientRole: recipient.role });
    }
  }));
}
