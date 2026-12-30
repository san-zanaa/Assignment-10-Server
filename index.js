import './environment.js';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { createDatabaseAccess, responseStatus } from './database-access.js';
import mongoose from 'mongoose';
import { mongoConnectionDiagnostics } from './mongo-connection-diagnostics.js';
import { rateLimit } from 'express-rate-limit';
import { createCustomerRequestRateLimiter } from './customer-request-rate-limit.js';
import { requireAdmin, requireCustomer, requireOperator, customerDashboard } from './customer-dashboard.js';
import { getOperatorDashboard } from './operator-dashboard.js';
import { collectOperatorRequest, getOperatorRequest, listOperatorRequests, recordOperatorWeights, recordOperatorRecycling } from './operator-requests.js';
import { getOperatorSchedule } from './operator-schedule.js';
import { listOperatorHistory } from './operator-history.js';
import { getOperatorProfile, updateOperatorProfile } from './operator-profile.js';
import { pickupOptions, estimatePickupRequest, createPickupRequest } from './pickup-requests.js';
import { listCustomerRequests, getCustomerRequest, cancelCustomerRequest } from './customer-requests.js';
import { listCustomerPayments } from './customer-payments.js';
import { getCustomerRecyclingImpact } from './customer-recycling-impact.js';
import {
  approveAdminRequest,
  assignAdminRequest,
  getAdminRequest,
  getAdminRequestOptions,
  listAdminRequests,
  rejectAdminRequest,
  scheduleAdminRequest,
} from './admin-requests.js';
import {
  getAdminCustomer,
  listAdminCustomers,
  updateAdminCustomerProfile,
  updateAdminCustomerStatus,
} from './admin-customers.js';
import {
  getAdminOperator,
  listAdminOperators,
  updateAdminOperatorProfile,
  updateAdminOperatorStatus,
} from './admin-operators.js';
import {
  publicCategories,
  createAdminCategory,
  listAdminCategories,
  updateAdminCategory,
  updateAdminCategoryStatus,
} from './admin-categories.js';
import {
  createAdminServiceArea,
  listAdminServiceAreas,
  updateAdminServiceArea,
  updateAdminServiceAreaStatus,
} from './admin-service-areas.js';
import { listBuybackRates, updateBuybackRate } from './buyback-rates.js';
import { getAdminPayment, listAdminPayments } from './admin-payments.js';
import { getAdminRecyclingRecord, listAdminRecycling } from './admin-recycling.js';
import { getAdminAnalytics } from './admin-analytics.js';
import {
  deleteNotification,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  unreadNotificationCount,
} from './notifications.js';
import {
  cancelCustomerCheckoutSession,
  createCustomerCheckoutSession,
  getCustomerStripePayment,
  handleStripeWebhook,
  ensureStripePaymentIndexes,
} from './stripe-payments.js';
import { stripeStartupStatus } from './stripe-config.js';
import { createPaymentReadiness } from './payment-readiness.js';
import { emailEnvironment, ensureEmailDeliveryIndexes } from './email-notifications.js';
import { resolveClientOrigin } from './security-config.js';
import {
  databaseNameFromMongoUri,
  isAllowedLocalReadOnlyRequest,
  resolveMongoUri,
} from './production-database-guard.js';

const app = express();
const port = Number(process.env.PORT || 5000);
const clientUrl = resolveClientOrigin(process.env.CLIENT_URL, process.env.NODE_ENV);
const mongoUri = resolveMongoUri(process.env);
const readOnly = databaseNameFromMongoUri(mongoUri)?.toLowerCase() === 'test';
if (readOnly && (process.env.NODE_ENV !== 'development' || process.env.VERCEL ||
    port !== 5000 || clientUrl !== 'http://localhost:3000')) {
  throw new Error('The test database is restricted to local development.');
}

const serverless = Boolean(process.env.VERCEL);
const database = createDatabaseAccess({ connection: mongoose.connection, connect: connectDatabase });
app.locals.database = database;

const stripeStatus = stripeStartupStatus();
const paymentReadiness = createPaymentReadiness({
  connection: mongoose.connection,
  ensureIndexes: ensureStripePaymentIndexes,
  stripeStatus,
});
if (stripeStatus.missing.length)
  console.warn('Stripe test integration is incomplete.', { missing: stripeStatus.missing });
else console.log('Stripe integration is restricted to test mode.');
const emailStatus = emailEnvironment();
if (!emailStatus.configured)
  console.warn('Transactional email is not configured.', { missing: [...(!emailStatus.apiKey ? ['RESEND_API_KEY'] : []), ...(!emailStatus.from ? ['EMAIL_FROM'] : [])] });

app.use(helmet({
  strictTransportSecurity: process.env.NODE_ENV === 'production'
    ? { maxAge: 31536000, includeSubDomains: false, preload: false }
    : false,
}));
app.use(cors({ origin: clientUrl, credentials: true }));
if (readOnly) {
  app.use((req, res, next) => {
    if (isAllowedLocalReadOnlyRequest(req.method, req.path)) return next();
    return res.status(403).json({ success: false, message: 'Local database access is read-only.' });
  });
}
async function waitForPaymentInitialization() {
  if (!paymentInitialization || paymentReadiness.ready()) return;
  let timer;
  try {
    await Promise.race([paymentInitialization, new Promise(resolve => { timer = setTimeout(resolve, 2500); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function requirePaymentReady(req, res, next) {
  await waitForPaymentInitialization();
  return paymentReadiness.requireReady(req, res, next);
}

// Stripe verifies the exact bytes it sent. Keep this route ahead of express.json().
app.post('/api/payments/stripe/webhook', database.requireDatabase, requirePaymentReady, express.raw({ type: 'application/json', limit: '1mb' }), handleStripeWebhook);
const pickupRequestLimit = createCustomerRequestRateLimiter();
app.post('/api/customer/requests', requireCustomer, pickupRequestLimit, express.json({ limit: '3mb' }), createPickupRequest);
app.use(express.json());

app.get('/', (_req, res) => {
  res.json({ success: true, message: 'EcoCycle API is running' });
});

app.get('/api/health', (_req, res) => {
  res.json({ success: true, service: 'ecocycle-api' });
});

app.get('/api/ready', async (_req, res) => {
  const connected = await database.available();
  res.status(connected ? 200 : 503).json({
    success: connected,
    database: connected ? 'connected' : 'unavailable',
    payment: paymentReadiness.ready() ? 'ready' : 'unavailable',
  });
});

app.get('/api/ready/payments', async (_req, res) => {
  if (await database.available()) await waitForPaymentInitialization();
  const ready = paymentReadiness.ready();
  res.status(ready ? 200 : 503).json({ success: ready, payment: ready ? 'ready' : 'unavailable' });
});

app.get('/api/public/categories', database.requireDatabase, publicCategories);
app.get('/api/customer/dashboard', requireCustomer, customerDashboard);
app.get('/api/operator/dashboard', requireOperator, getOperatorDashboard);
app.get('/api/operator/requests', requireOperator, listOperatorRequests);
app.get('/api/operator/requests/:requestNumber', requireOperator, getOperatorRequest);
app.post('/api/operator/requests/:requestNumber/collect', requireOperator, collectOperatorRequest);
app.post('/api/operator/requests/:requestNumber/weights', requireOperator, recordOperatorWeights);
app.post('/api/operator/requests/:requestNumber/recycling', requireOperator, recordOperatorRecycling);
app.get('/api/operator/schedule', requireOperator, getOperatorSchedule);
app.get('/api/operator/history', requireOperator, listOperatorHistory);
app.get('/api/operator/profile', requireOperator, getOperatorProfile);
app.patch('/api/operator/profile', requireOperator, updateOperatorProfile);
app.get('/api/customer/pickup-options', requireCustomer, pickupOptions);
app.post('/api/customer/pickup-options/estimate', requireCustomer, estimatePickupRequest);
app.get('/api/customer/requests', requireCustomer, listCustomerRequests);
app.get('/api/customer/requests/:requestNumber', requireCustomer, getCustomerRequest);
app.post('/api/customer/requests/:requestNumber/cancel', requireCustomer, cancelCustomerRequest);
app.get('/api/customer/payments', requireCustomer, listCustomerPayments);
const paymentInitiationLimit = rateLimit({
  windowMs: 60_000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => `customer:${String(req.customerId)}`,
  message: { success: false, message: 'Too many payment attempts. Wait a moment and retry.' },
});
app.post('/api/customer/payments/checkout', requireCustomer, paymentInitiationLimit, requirePaymentReady, createCustomerCheckoutSession);
app.get('/api/customer/payments/:paymentId', requireCustomer, getCustomerStripePayment);
app.post('/api/customer/payments/:paymentId/cancel', requireCustomer, requirePaymentReady, cancelCustomerCheckoutSession);
app.get('/api/customer/recycling-impact', requireCustomer, getCustomerRecyclingImpact);
app.get('/api/customer/notifications', requireCustomer, listNotifications);
app.get('/api/customer/notifications/unread-count', requireCustomer, unreadNotificationCount);
app.patch('/api/customer/notifications/read-all', requireCustomer, markAllNotificationsRead);
app.patch('/api/customer/notifications/:notificationId/read', requireCustomer, markNotificationRead);
app.delete('/api/customer/notifications/:notificationId', requireCustomer, deleteNotification);
app.get('/api/operator/notifications', requireOperator, listNotifications);
app.get('/api/operator/notifications/unread-count', requireOperator, unreadNotificationCount);
app.patch('/api/operator/notifications/read-all', requireOperator, markAllNotificationsRead);
app.patch('/api/operator/notifications/:notificationId/read', requireOperator, markNotificationRead);
app.delete('/api/operator/notifications/:notificationId', requireOperator, deleteNotification);
app.get('/api/admin/notifications', requireAdmin, listNotifications);
app.get('/api/admin/notifications/unread-count', requireAdmin, unreadNotificationCount);
app.patch('/api/admin/notifications/read-all', requireAdmin, markAllNotificationsRead);
app.patch('/api/admin/notifications/:notificationId/read', requireAdmin, markNotificationRead);
app.delete('/api/admin/notifications/:notificationId', requireAdmin, deleteNotification);
app.get('/api/admin/requests/options', requireAdmin, getAdminRequestOptions);
app.get('/api/admin/requests', requireAdmin, listAdminRequests);
app.get('/api/admin/requests/:requestNumber', requireAdmin, getAdminRequest);
app.post('/api/admin/requests/:requestNumber/approve', requireAdmin, approveAdminRequest);
app.post('/api/admin/requests/:requestNumber/reject', requireAdmin, rejectAdminRequest);
app.post('/api/admin/requests/:requestNumber/assign', requireAdmin, assignAdminRequest);
app.post('/api/admin/requests/:requestNumber/schedule', requireAdmin, scheduleAdminRequest);
app.get('/api/admin/customers', requireAdmin, listAdminCustomers);
app.get('/api/admin/customers/:customerId', requireAdmin, getAdminCustomer);
app.patch('/api/admin/customers/:customerId/profile', requireAdmin, updateAdminCustomerProfile);
app.patch('/api/admin/customers/:customerId/status', requireAdmin, updateAdminCustomerStatus);
app.get('/api/admin/operators', requireAdmin, listAdminOperators);
app.get('/api/admin/operators/:operatorId', requireAdmin, getAdminOperator);
app.patch('/api/admin/operators/:operatorId/profile', requireAdmin, updateAdminOperatorProfile);
app.patch('/api/admin/operators/:operatorId/status', requireAdmin, updateAdminOperatorStatus);
app.get('/api/admin/buyback-rates', requireAdmin, listBuybackRates);
app.patch('/api/admin/buyback-rates/:id', requireAdmin, updateBuybackRate);
app.get('/api/admin/categories', requireAdmin, listAdminCategories);
app.post('/api/admin/categories', requireAdmin, createAdminCategory);
app.patch('/api/admin/categories/:categoryId', requireAdmin, updateAdminCategory);
app.patch('/api/admin/categories/:categoryId/status', requireAdmin, updateAdminCategoryStatus);
app.get('/api/admin/service-areas', requireAdmin, listAdminServiceAreas);
app.post('/api/admin/service-areas', requireAdmin, createAdminServiceArea);
app.patch('/api/admin/service-areas/:areaId', requireAdmin, updateAdminServiceArea);
app.patch('/api/admin/service-areas/:areaId/status', requireAdmin, updateAdminServiceAreaStatus);
app.get('/api/admin/payments', requireAdmin, listAdminPayments);
app.get('/api/admin/payments/:paymentId', requireAdmin, getAdminPayment);
app.get('/api/admin/recycling', requireAdmin, listAdminRecycling);
app.get('/api/admin/recycling/:requestNumber/:categoryIndex', requireAdmin, getAdminRecyclingRecord);
app.get('/api/admin/analytics', requireAdmin, getAdminAnalytics);

app.use((_req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

app.use((error, req, res, _next) => {
  const status = responseStatus(error);
  if (status >= 500) {
    console.error('API request failed', { method: req.method, route: req.route?.path || 'unknown', status, errorType: error.name });
  }
  res.status(status).json({
    success: false,
    message: status === 413 ? 'The pickup request is too large. Reduce the size of your photos.' : status === 503 ? 'Database unavailable' : status === 500 ? 'Internal server error' : 'Invalid request',
  });
});

// Vercel's Express runtime uses this default export as the function entry
// point. app.listen() below remains the entry for local and long-running hosts.
export default app;

const server = serverless ? undefined : app.listen(port, readOnly ? '127.0.0.1' : undefined, () => {
  console.log(`EcoCycle API listening on port ${port}`);
});

let retryTimer;
let stopping = false;
let connectionEverSucceeded = false;
let paymentInitialization;

mongoose.connection.on('error', (error) => {
  console.error('MongoDB connection error', mongoConnectionDiagnostics(error, connectionEverSucceeded));
});
mongoose.connection.on('disconnected', () => {
  paymentInitialization = undefined;
  paymentReadiness.reset();
  if (!stopping) console.warn('MongoDB disconnected; the API is not ready.');
});

mongoose.connection.on('connected', () => {
  connectionEverSucceeded = true;
  if (readOnly || stopping) return;
  paymentInitialization = paymentReadiness.initialize().then((ready) => {
    if (!ready && !stopping) console.error('Payment database protections are unavailable.');
  });
});

async function connectDatabase() {
  if (stopping) return;
  if (!mongoUri) {
    console.error('Configure MONGODB_URI or MONGODB_URL before starting the API.');
    return;
  }
  try {
    await mongoose.connect(mongoUri, {
      serverSelectionTimeoutMS: 15000,
      ...(readOnly && { autoIndex: false, autoCreate: false }),
    });
  } catch (error) {
    console.error('MongoDB initial connection failed.', mongoConnectionDiagnostics(error, connectionEverSucceeded));
    return;
  }
  if (readOnly) {
    console.log('MongoDB connected in read-only local development mode.');
    return;
  }
  try {
    await ensureEmailDeliveryIndexes(mongoose.connection.db.collection('emailDeliveryLogs'));
  } catch (error) {
    console.error('Email delivery indexes are unavailable; email dispatch will fail closed.', { errorType: error.name });
  }
  console.log('MongoDB connected');
}

async function startLocalDatabase() {
  const connected = await database.start();
  if (!connected && !stopping) retryTimer = setTimeout(startLocalDatabase, 5000);
}

if (!serverless && mongoUri) void startLocalDatabase();

async function shutdown() {
  stopping = true;
  clearTimeout(retryTimer);
  server?.close();
  await mongoose.disconnect();
}

if (server) {
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
