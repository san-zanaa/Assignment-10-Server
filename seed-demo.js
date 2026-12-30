import './environment.js';
import { resolveMongoUri } from './production-database-guard.js';
import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { accounts, categories, areas, scenarios, makePickup } from './demo-data.js';
import { nameKey } from './admin-categories.js';
import { identifiers } from './customer-dashboard.js';
import { ensureNotificationIndexes, makeNotification } from './notifications.js';
import { balanced } from './recycling-rules.js';

config({ path: fileURLToPath(new URL('.env.demo', import.meta.url)), quiet: true });
let origin;
const mongoUri = resolveMongoUri(process.env);
const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const passwords = { customer: process.env.DEMO_CUSTOMER_PASSWORD, operator: process.env.DEMO_OPERATOR_PASSWORD };

class SeedError extends Error {}

function checkConfiguration() {
  try {
    origin = new URL(process.env.BETTER_AUTH_URL || process.env.CLIENT_URL || 'http://localhost:3000');
  } catch {
    throw new SeedError('Check BETTER_AUTH_URL or CLIENT_URL.');
  }
  if (!mongoUri || !email || !process.env.ADMIN_PASSWORD)
    throw new SeedError('Set the MongoDB connection and existing Admin credentials.');
  if (origin.username || origin.password || (origin.protocol !== 'https:' &&
      !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))))
    throw new SeedError('Use a trusted HTTPS auth origin or local development server.');
  for (const [role, password] of Object.entries(passwords)) {
    if (!password || password.length < 16 || password.length > 128 ||
        password === process.env.ADMIN_PASSWORD || passwords.customer === passwords.operator)
      throw new SeedError(`Provide distinct 16 to 128 character demo passwords. Check DEMO_${role.toUpperCase()}_PASSWORD.`);
  }
}

async function authCall(path, body, cookie) {
  const response = await fetch(new URL('/api/auth/' + path, origin), {
    method: body ? 'POST' : 'GET',
    headers: { origin: origin.origin, 'content-type': 'application/json', ...(cookie && { cookie }) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error', signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new SeedError(`Better Auth ${path} failed (HTTP ${response.status}).`);
  return response;
}

async function ensureAccounts(db, admin) {
  const users = db.collection('user');
  const profiles = [];
  let cookie;
  let created = 0;
  try {
    for (const profile of accounts) {
      const { role, email } = profile;
      const existing = await users.findOne({ email }, { projection: { role: 1, isDemo: 1, demoKey: 1, active: 1, name: 1, email: 1, banned: 1 } });
      if (existing && (existing.isDemo !== true || existing.demoKey !== email || existing.role !== role))
        throw new SeedError(`Account conflict for ${email}. Existing accounts are preserved.`);
      profiles.push(existing);
    }
    for (const [index, profile] of accounts.entries()) {
      const { name, role, email, active } = profile;
      if (!profiles[index]) {
        if (!cookie) {
          const login = await authCall('sign-in/email', { email: admin.email, password: process.env.ADMIN_PASSWORD });
          cookie = login.headers.getSetCookie().map(entry => entry.split(';')[0]).join('; ');
          const session = await (await authCall('get-session', undefined, cookie)).json();
          if (session?.user?.id !== String(admin._id) || !await db.collection('session').findOne({
            _id: { $in: identifiers(session.session.id) }, userId: { $in: identifiers(String(admin._id)) },
          })) throw new SeedError('The authentication service must use the same database and Admin.');
        }
        const response = await authCall('admin/create-user', {
          name, email, role, password: active ? passwords[role] : randomBytes(32).toString('base64url'),
          data: { isDemo: true, demoKey: email, active },
        }, cookie);
        const { user } = await response.json();
        profiles[index] = await users.findOne({
          _id: { $in: identifiers(user.id) }, email, role, isDemo: true, demoKey: email, active,
        }, { projection: { name: 1, email: 1, role: 1, active: 1 } });
        if (!profiles[index]) throw new SeedError(`Demo account creation could not be verified for ${email}.`);
        created++;
      }
      const credential = await db.collection('account').findOne({
        userId: { $in: identifiers(String(profiles[index]._id)) }, providerId: 'credential', password: { $type: 'string', $ne: '' },
      }, { projection: { _id: 1 } });
      if (!credential) throw new SeedError(`Missing Better Auth credential for ${email}.`);
    }
    console.log(`user: ${created} created, ${profiles.length - created} reused. account: ${created} credentials created.`);
    return profiles;
  } finally {
    if (cookie) await authCall('sign-out', {}, cookie);
  }
}

async function insertCatalog(collection, records, session, now, counts) {
  const result = [];
  for (const item of records) {
    const key = nameKey(item.name, true);
    const filter = { isDemo: true, demoKey: key };
    const saved = await collection.findOneAndUpdate(filter, {
      $setOnInsert: { ...item, nameKey: key, createdAt: now, updatedAt: now },
    }, { upsert: true, returnDocument: 'after', session, includeResultMetadata: true });
    if (!saved.value.active) throw new SeedError(`Demo catalog entry is inactive: ${item.name}.`);
    if (!saved.lastErrorObject.updatedExisting) counts[collection.collectionName]++;
    result.push(saved.value);
  }
  return result;
}

async function seedRecords(db, profiles, adminId) {
  const now = new Date();
  const customers = profiles.filter(user => user.role === 'customer');
  const operators = profiles.filter(user => user.role === 'operator');
  const requests = db.collection('collectionRequests');
  const payments = db.collection('payments');
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const counts = {
        categories: 0, serviceAreas: 0,
        collectionRequestsCreated: 0, collectionRequestsUpdated: 0,
        paymentsCreated: 0, paymentsUpdated: 0, paymentsUnchanged: 0,
        recyclingLines: 0, collectedWeightKg: 0, recyclableWeightKg: 0,
        nonRecyclableWeightKg: 0, notifications: 0,
      };
      const catalog = await insertCatalog(db.collection('categories'), categories, session, now, counts);
      const serviceAreas = await insertCatalog(db.collection('serviceAreas'), areas, session, now, counts);
      for (const scenario of scenarios(now)) {
        const { requestNumber } = scenario;
        const existing = await requests.findOne({ requestNumber }, { session });
        const { request, payment } = makePickup(scenario, catalog, serviceAreas, customers, operators, adminId, now);
        let requestId;
        if (existing) {
          if (existing.isDemo !== true || existing.demoKey !== requestNumber ||
              String(existing.customerId) !== String(customers[scenario.customer]._id))
            throw new SeedError(`Request number collision: ${requestNumber}.`);
          requestId = existing._id;
          const linesNeedNormalization = request.categories.some((line, index) => {
            const saved = existing.categories?.[index];
            if (!saved || String(saved.categoryId) !== String(line.categoryId) ||
                saved.processingStatus !== 'PENDING' || saved.processingNotes !== line.processingNotes ||
                saved.actualWeight !== line.actualWeight) return true;
            return line.actualWeight !== undefined && !balanced(saved);
          });
          const requestNeedsNormalization = existing.status !== request.status ||
            existing.paymentStatus !== request.paymentStatus || linesNeedNormalization ||
            existing.status === 'PAID' || existing.status === 'COMPLETED' ||
            existing.paymentStatus === 'PAID' || existing.categories?.some(line => line.processingStatus === 'PROCESSED');
          if (requestNeedsNormalization) {
            await requests.replaceOne(
              { _id: existing._id, isDemo: true, demoKey: requestNumber },
              { ...request, _id: existing._id, idempotencyKey: existing.idempotencyKey ?? request.idempotencyKey },
              { session },
            );
            counts.collectionRequestsUpdated++;
          }
        } else {
          const { insertedId } = await requests.insertOne(request, { session });
          requestId = insertedId;
          counts.collectionRequestsCreated++;
        }
        if (payment) {
          const existingPayment = await payments.findOne({ isDemo: true, demoKey: requestNumber }, { session });
          if (existingPayment) {
            if (existingPayment.requestNumber !== requestNumber ||
                String(existingPayment.customerId) !== String(request.customerId))
              throw new SeedError(`Payment conflict for ${requestNumber}.`);
            const paymentNeedsNormalization = existingPayment.provider !== 'demo' ||
              existingPayment.transactionId !== payment.transactionId ||
              existingPayment.status !== payment.status || existingPayment.verifiedAt ||
              existingPayment.stripeCheckoutSessionId || existingPayment.stripePaymentIntentId ||
              existingPayment.webhookEventIds?.length || String(existingPayment.requestId) !== String(requestId);
            if (paymentNeedsNormalization) {
              await payments.replaceOne(
                { _id: existingPayment._id, isDemo: true, demoKey: requestNumber },
                { ...payment, requestId, _id: existingPayment._id },
                { session },
              );
              counts.paymentsUpdated++;
            } else counts.paymentsUnchanged++;
          } else {
            const collision = await payments.findOne({
              $or: [{ requestNumber }, { transactionId: payment.transactionId }],
            }, { session });
            if (collision) throw new SeedError(`Payment conflict for ${requestNumber}.`);
            await payments.insertOne({ ...payment, requestId }, { session });
            counts.paymentsCreated++;
          }
          for (const line of request.categories) {
            if (typeof line.actualWeight !== 'number') continue;
            counts.recyclingLines++;
            counts.collectedWeightKg += line.actualWeight;
            counts.recyclableWeightKg += line.recyclableWeight;
            counts.nonRecyclableWeightKg += line.nonRecyclableWeight;
          }
        }
      }
      const demoRequests = await requests.find({ isDemo: true, demoKey: { $type: 'string' } }, { session }).toArray();
      const notifications = [];
      const add = (request, recipientId, recipientRole, type, title, message, stamp, suffix) => {
        notifications.push(makeNotification({
          recipientId,
          recipientRole,
          type,
          title,
          message,
          request,
          isDemo: true,
          createdAt: stamp instanceof Date ? stamp : request.createdAt,
          demoKey: `${request.requestNumber}:${recipientRole}:${String(recipientId)}:${suffix}`,
        }));
      };
      for (const request of demoRequests) {
        add(request, request.customerId, 'customer', 'REQUEST_SUBMITTED', 'Pickup request submitted', `Pickup ${request.requestNumber} was submitted successfully.`, request.createdAt, 'submitted');
        add(request, adminId, 'admin', 'REQUEST_SUBMITTED', 'New pickup request', `Pickup ${request.requestNumber} was submitted for review.`, request.createdAt, 'admin-submitted');
        for (const event of request.statusHistory ?? []) {
          if (event.status === 'APPROVED') add(request, request.customerId, 'customer', 'REQUEST_APPROVED', 'Pickup request approved', `Pickup ${request.requestNumber} was approved.`, event.at, 'approved');
          if (event.status === 'REJECTED') add(request, request.customerId, 'customer', 'REQUEST_REJECTED', 'Pickup request rejected', `Pickup ${request.requestNumber} was rejected.`, event.at, 'rejected');
        }
        if (request.operator?.id) {
          const assignedAt = request.operator.assignedAt ?? request.createdAt;
          add(request, request.operator.id, 'operator', 'OPERATOR_ASSIGNED', 'New pickup assigned', `Pickup ${request.requestNumber} is assigned to you.`, assignedAt, 'operator-assigned');
          add(request, request.customerId, 'customer', 'OPERATOR_ASSIGNED', 'Operator assigned', `An operator has been assigned to pickup ${request.requestNumber}.`, assignedAt, 'customer-assigned');
          add(request, request.operator.id, 'operator', 'PICKUP_SCHEDULED', 'Pickup scheduled', `Pickup ${request.requestNumber} is scheduled for ${request.pickup.scheduledDate} at ${request.pickup.scheduledTime}.`, request.pickup.scheduledAt ?? assignedAt, 'operator-scheduled');
          add(request, request.customerId, 'customer', 'PICKUP_SCHEDULED', 'Pickup scheduled', `Pickup ${request.requestNumber} is scheduled for ${request.pickup.scheduledDate} at ${request.pickup.scheduledTime}.`, request.pickup.scheduledAt ?? assignedAt, 'customer-scheduled');
        }
        if (['COLLECTED', 'AWAITING_PAYMENT', 'PAID', 'COMPLETED'].includes(request.status)) {
          const collectedAt = request.statusHistory?.find((event) => event.status === 'COLLECTED')?.at ?? request.collectionDate ?? request.updatedAt;
          add(request, request.customerId, 'customer', 'COLLECTION_COMPLETED', 'Pickup collected', `Pickup ${request.requestNumber} has been collected.`, collectedAt, 'customer-collected');
          add(request, adminId, 'admin', 'COLLECTION_COMPLETED', 'Pickup collected', `Pickup ${request.requestNumber} was collected by its assigned operator.`, collectedAt, 'admin-collected');
        }
        if (request.paymentStatus && request.paymentStatus !== 'UNPAID') {
          add(request, request.customerId, 'customer', 'PAYMENT_STATUS_UPDATED', `Payment ${request.paymentStatus.toLowerCase()}`, `Payment for pickup ${request.requestNumber} is ${request.paymentStatus.toLowerCase()}.`, request.updatedAt, 'payment-status');
          add(request, adminId, 'admin', 'PAYMENT_STATUS_UPDATED', 'Payment status changed', `Payment for pickup ${request.requestNumber} is ${request.paymentStatus.toLowerCase()}.`, request.updatedAt, 'admin-payment-status');
        }
        if (request.categories?.some((line) => line.processingStatus === 'PROCESSED')) {
          add(request, request.customerId, 'customer', 'RECYCLING_AVAILABLE', 'Recycling information available', `Recycling results for pickup ${request.requestNumber} are available.`, request.updatedAt, 'customer-recycling');
        }
      }
      const notificationsCollection = db.collection('notifications');
      await ensureNotificationIndexes(notificationsCollection);
      if (notifications.length) {
        const result = await notificationsCollection.bulkWrite(notifications.map((notification) => ({
          updateOne: {
            filter: { demoKey: notification.demoKey },
            update: { $set: notification },
            upsert: true,
          },
        })), { session, ordered: false });
        counts.notifications = result.upsertedCount;
      }
      return counts;
    });
  } finally {
    await session.endSession();
  }
}

async function seed() {
  checkConfiguration();
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 10000 });
  const db = mongoose.connection.db;
  const admin = await db.collection('user').findOne({
    email, role: 'admin', active: { $ne: false }, banned: { $ne: true }, isDemo: { $ne: true },
  }, { projection: { email: 1 } });
  if (!admin) throw new SeedError('The configured active Admin was not found.');
  // Only marked seed documents participate in these unique indexes.
  for (const name of ['user', 'categories', 'serviceAreas', 'collectionRequests', 'payments']) {
    await db.collection(name).createIndex({ demoKey: 1 }, {
      name: 'unique_demo_key', unique: true, partialFilterExpression: { isDemo: true, demoKey: { $type: 'string' } },
    });
  }
  await ensureNotificationIndexes(db.collection('notifications'));
  const profiles = await ensureAccounts(db, admin);
  const counts = await seedRecords(db, profiles, String(admin._id));
  console.log('Demo records created:', counts);
  console.log('Sign in with demo.customer.01@ecocycle.test or demo.operator.01@ecocycle.test.');
}

try {
  await seed();
} catch (error) {
  console.error('Demo seed failed:', error instanceof SeedError ? error.message : error.name);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
