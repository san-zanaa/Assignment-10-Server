import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createNotifications, makeNotification, notifyAdministrators } from './notifications.js';
import { identifiers } from './identifiers.js';
import { createStripeClient, stripeEnvironment } from './stripe-config.js';

const checkoutBodySchema = z.object({ requestNumber: z.string().trim().min(4).max(80) }).strict();
const objectIdSchema = z.string().regex(/^[a-f\d]{24}$/i);
const supportedEvents = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
  'payment_intent.payment_failed',
]);
let indexPromises = new WeakMap();

export class StripePaymentError extends Error {
  constructor(message, status = 500, code = 'PAYMENT_ERROR') {
    super(message);
    this.name = 'StripePaymentError';
    this.status = status;
    this.code = code;
  }
}

export function stripeAmountMinor(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw new StripePaymentError('The final pickup amount is not payable.', 409, 'INVALID_AMOUNT');
  const amount = Math.round(value * 100);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 99999999 || Math.abs(value - amount / 100) > 0.000001)
    throw new StripePaymentError('The final pickup amount is outside Stripe’s supported range.', 409, 'INVALID_AMOUNT');
  return amount;
}

export async function ensureStripePaymentIndexes(db) {
  const payments = db.collection('payments');
  if (typeof payments.createIndexes !== 'function') throw new Error('Payment indexes unavailable');
  let pending = indexPromises.get(payments);
  if (!pending) {
    pending = payments.createIndexes([
      { key: { customerId: 1, createdAt: -1, _id: -1 }, name: 'stripe_customer_payment_history', partialFilterExpression: { provider: 'stripe' } },
      { key: { requestId: 1, attemptNumber: 1 }, name: 'unique_stripe_request_attempt', unique: true, partialFilterExpression: { provider: 'stripe', isDemo: false } },
      { key: { paymentReference: 1 }, name: 'unique_stripe_payment_reference', unique: true, partialFilterExpression: { provider: 'stripe', paymentReference: { $type: 'string' } } },
      { key: { stripeCheckoutSessionId: 1 }, name: 'unique_stripe_checkout_session', unique: true, partialFilterExpression: { stripeCheckoutSessionId: { $type: 'string' } } },
      { key: { stripePaymentIntentId: 1 }, name: 'unique_stripe_payment_intent', unique: true, partialFilterExpression: { stripePaymentIntentId: { $type: 'string' } } },
      { key: { requestId: 1 }, name: 'unique_verified_stripe_payment_per_request', unique: true, partialFilterExpression: { provider: 'stripe', isDemo: false, status: 'PAID' } },
    ]).catch((error) => {
      indexPromises.delete(payments);
      throw error;
    });
    indexPromises.set(payments, pending);
  }
  await pending;
  const events = db.collection('stripeWebhookEvents');
  if (typeof events.createIndex !== 'function') throw new Error('Payment event indexes unavailable');
  await events.createIndex({ receivedAt: -1 }, { name: 'stripe_webhook_event_history' });
}

function ownerFilter(req) {
  return {
    ...req.dataScope,
    customerId: { $in: identifiers(req.customerId) },
  };
}

function privateResponse(res, data, status = 200) {
  res.set('Cache-Control', 'private, no-store');
  return res.status(status).json({ success: true, data });
}

function sameId(a, b) {
  return Boolean(a && b && String(a) === String(b));
}

function sessionId(value) {
  return typeof value === 'string' ? value : value?.id;
}

function safePayment(payment, canRetry = false) {
  return {
    id: String(payment._id),
    paymentReference: payment.paymentReference,
    requestNumber: payment.requestNumber,
    status: payment.status,
    amount: payment.amount,
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    paymentProvider: payment.provider,
    paymentMethod: payment.paymentMethod,
    stripeCheckoutSessionId: payment.stripeCheckoutSessionId,
    stripePaymentIntentId: payment.stripePaymentIntentId,
    attemptNumber: payment.attemptNumber,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
    verifiedAt: payment.verifiedAt,
    expiresAt: payment.expiresAt,
    webhookEventIds: Array.isArray(payment.webhookEventIds) ? payment.webhookEventIds : [],
    failureReason: payment.failureReason,
    canRetry,
  };
}

function defaultTransaction(work) {
  return mongoose.startSession().then(async (session) => {
    try {
      let result;
      await session.withTransaction(async () => {
        result = await work(session);
      });
      return result;
    } finally {
      await session.endSession();
    }
  });
}

function transactionOptions(session) {
  return session ? { session } : {};
}

function checkoutUrls(frontendUrl, paymentId) {
  const base = frontendUrl.replace(/\/+$/, '');
  return {
    success_url: `${base}/dashboard/payment-return?payment_id=${encodeURIComponent(paymentId)}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/dashboard/payment-return?payment_id=${encodeURIComponent(paymentId)}&cancelled=1`,
  };
}

function metadataFor(payment) {
  return {
    paymentId: String(payment._id),
    paymentReference: payment.paymentReference,
    requestId: String(payment.requestId),
    requestNumber: payment.requestNumber,
    customerId: String(payment.customerId),
  };
}

async function reservePaymentAttempt({ db, req, requestNumber, now, runTransaction }) {
  const requests = db.collection('collectionRequests');
  const payments = db.collection('payments');
  const owner = ownerFilter(req);
  const paymentId = new mongoose.Types.ObjectId();
  const reference = `ECO-PAY-${randomUUID().replaceAll('-', '').toUpperCase()}`;
  const claimFilter = {
    ...owner,
    requestNumber,
    status: 'AWAITING_PAYMENT',
    paymentStatus: { $in: ['UNPAID', 'FAILED'] },
    $or: [
      { activePaymentAttemptId: { $exists: false } },
      { activePaymentAttemptId: null },
    ],
  };

  return runTransaction(async (session) => {
    const request = await requests.findOneAndUpdate(
      claimFilter,
      {
        $set: { paymentStatus: 'PENDING', activePaymentAttemptId: paymentId, updatedAt: now },
        $inc: { paymentAttemptCount: 1 },
      },
      { ...transactionOptions(session), returnDocument: 'after' },
    );
    if (!request) return null;
    const amountMinor = stripeAmountMinor(request.finalFee);
    const currency = typeof request.currency === 'string' ? request.currency.toLowerCase() : 'bdt';
    if (currency !== 'bdt')
      throw new StripePaymentError('This pickup request has an unsupported payment currency.', 409, 'UNSUPPORTED_CURRENCY');
    const payment = {
      _id: paymentId,
      provider: 'stripe',
      isDemo: false,
      paymentReference: reference,
      transactionId: reference,
      requestId: request._id,
      requestNumber: request.requestNumber,
      customerId: request.customerId,
      amountMinor,
      amount: amountMinor / 100,
      currency: 'BDT',
      status: 'PENDING',
      paymentMethod: 'Stripe Checkout',
      attemptNumber: request.paymentAttemptCount,
      webhookEventIds: [],
      createdAt: now,
      updatedAt: now,
    };
    await payments.insertOne(payment, transactionOptions(session));
    return { payment, request };
  });
}

async function markAttemptFailed({ db, payment, reason, now = new Date(), runTransaction = defaultTransaction, eventId }) {
  const requests = db.collection('collectionRequests');
  const payments = db.collection('payments');
  return runTransaction(async (session) => {
    const updatedPayment = await payments.findOneAndUpdate(
      { _id: payment._id, provider: 'stripe', isDemo: false, status: 'PENDING' },
      {
        $set: { status: 'FAILED', failureReason: reason, updatedAt: now },
        ...(eventId ? { $addToSet: { webhookEventIds: eventId } } : {}),
      },
      { ...transactionOptions(session), returnDocument: 'after' },
    );
    if (!updatedPayment) return { changed: false };
    const updatedRequest = await requests.findOneAndUpdate(
      {
        _id: payment.requestId,
        ...ownerFilter({ customerId: payment.customerId, dataScope: { isDemo: { $ne: true } } }),
        status: 'AWAITING_PAYMENT',
        paymentStatus: 'PENDING',
        activePaymentAttemptId: payment._id,
      },
      {
        $set: { paymentStatus: 'FAILED', updatedAt: now },
        $unset: { activePaymentAttemptId: '' },
      },
      { ...transactionOptions(session), returnDocument: 'after' },
    );
    if (!updatedRequest) throw new StripePaymentError('The pickup payment state changed before the attempt could be finalized.', 409, 'PAYMENT_STATE_CHANGED');
    return { changed: true, payment: updatedPayment, request: updatedRequest };
  });
}

async function notifyPaymentChange(db, { payment, request, title, message, eventKey, type = 'PAYMENT_STATUS_UPDATED' }) {
  const createdAt = payment.verifiedAt || payment.updatedAt || new Date();
  await createNotifications(db, [
    makeNotification({
      recipientId: request.customerId,
      recipientRole: 'customer',
      title,
      message,
      type,
      request,
      createdAt,
      eventKey: `${eventKey}:customer`,
    }),
  ]);
  await notifyAdministrators(db, {
    title: type === 'OPERATIONAL_ATTENTION' ? title : 'Payment status changed',
    message: type === 'OPERATIONAL_ATTENTION' ? message : `Payment for pickup ${request.requestNumber} is ${payment.status.toLowerCase()}.`,
    type: type === 'OPERATIONAL_ATTENTION' ? type : 'PAYMENT_STATUS_UPDATED',
    request,
    createdAt,
    eventKey: `${eventKey}:admin`,
  });
}

function stripePaymentFilter(paymentId, customerId, dataScope) {
  return {
    _id: new mongoose.Types.ObjectId(paymentId),
    ...dataScope,
    customerId: { $in: identifiers(customerId) },
    provider: 'stripe',
    isDemo: false,
  };
}

async function latestRequestPayment(db, payment) {
  return db.collection('payments').findOne(
    { requestId: payment.requestId, customerId: payment.customerId, provider: 'stripe', isDemo: false },
    { sort: { attemptNumber: -1, createdAt: -1, _id: -1 }, projection: { _id: 1 } },
  );
}

async function retryEligibility(db, payment) {
  if (payment.status !== 'FAILED' || payment.isDemo === true) return false;
  const [latest, request] = await Promise.all([
    latestRequestPayment(db, payment),
    db.collection('collectionRequests').findOne({
      _id: payment.requestId,
      customerId: { $in: identifiers(payment.customerId) },
      isDemo: { $ne: true },
    }, { projection: { status: 1, paymentStatus: 1, activePaymentAttemptId: 1 } }),
  ]);
  return sameId(latest?._id, payment._id) && request?.status === 'AWAITING_PAYMENT' && request.paymentStatus === 'FAILED' && !request.activePaymentAttemptId;
}

export function createStripePaymentHandlers({
  getDb = () => mongoose.connection.db,
  getStripe = createStripeClient,
  getConfig = stripeEnvironment,
  runTransaction = defaultTransaction,
  now = () => new Date(),
  logger = console,
} = {}) {
  async function createCheckoutSession(req, res) {
    if (req.dataScope?.isDemo === true)
      return res.status(403).json({ success: false, message: 'Demo accounts cannot create real Stripe payments.' });
    const parsed = checkoutBodySchema.safeParse(req.body);
    if (!parsed.success)
      return res.status(400).json({ success: false, message: 'Provide a valid pickup request number.' });
    const db = getDb();
    const requests = db.collection('collectionRequests');
    const requestFilter = { ...ownerFilter(req), requestNumber: parsed.data.requestNumber };
    const requestBefore = await requests.findOne(requestFilter);
    if (!requestBefore) return res.status(404).json({ success: false, message: 'Pickup request not found.' });
    if (requestBefore.isDemo === true)
      return res.status(403).json({ success: false, message: 'Demo requests cannot create real Stripe payments.' });
    if (requestBefore.status !== 'AWAITING_PAYMENT' || !['UNPAID', 'FAILED', 'PENDING'].includes(requestBefore.paymentStatus))
      return res.status(409).json({ success: false, message: 'This pickup request is not eligible for payment.' });

    let client;
    try {
      const config = getConfig();
      if (!config.checkoutAvailable || !config.webhookSecret)
        return res.status(503).json({ success: false, message: 'Stripe test Checkout is not configured. Please retry after service setup.' });
      client = getStripe();
    } catch {
      return res.status(503).json({ success: false, message: 'Stripe test Checkout is not configured. Please retry after service setup.' });
    }
    if (requestBefore.paymentStatus === 'PENDING' && requestBefore.activePaymentAttemptId) {
      const existing = await db.collection('payments').findOne({
        _id: requestBefore.activePaymentAttemptId,
        ...ownerFilter(req),
        provider: 'stripe',
        isDemo: false,
        status: 'PENDING',
      });
      if (existing?.stripeCheckoutSessionId) {
        try {
          const currentSession = await client.checkout.sessions.retrieve(existing.stripeCheckoutSessionId);
          if (currentSession.status === 'open' && currentSession.url)
            return res.json({ success: true, data: { paymentId: String(existing._id), paymentReference: existing.paymentReference, url: currentSession.url, status: existing.status, reused: true } });
        } catch (error) {
          logger.error('Stripe Checkout session lookup failed', { errorType: error?.name || 'UnknownError' });
          return res.status(503).json({ success: false, message: 'The existing Checkout Session could not be checked. Please retry shortly.' });
        }
      }
      return res.status(409).json({ success: false, message: 'A payment attempt is already being verified. Refresh payment status before trying again.' });
    }

    let reserved;
    try {
      reserved = await reservePaymentAttempt({ db, req, requestNumber: parsed.data.requestNumber, now: now(), runTransaction });
    } catch (error) {
      if (error instanceof StripePaymentError)
        return res.status(error.status).json({ success: false, message: error.message });
      logger.error('Stripe payment reservation failed', { errorType: error?.name || 'UnknownError' });
      return res.status(503).json({ success: false, message: 'The payment attempt could not be started. Please retry.' });
    }
    if (!reserved) {
      const refreshed = await requests.findOne(requestFilter);
      if (refreshed?.paymentStatus === 'PENDING' && refreshed.activePaymentAttemptId)
        return res.status(409).json({ success: false, message: 'A payment attempt is already being created. Refresh payment status and retry.' });
      return res.status(409).json({ success: false, message: 'This pickup request changed or is no longer eligible for payment.' });
    }

    const { payment, request } = reserved;
    const metadata = metadataFor(payment);
    try {
      const config = getConfig();
      const session = await client.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: ['card'],
        line_items: [{
          quantity: 1,
          price_data: {
            currency: 'bdt',
            unit_amount: payment.amountMinor,
            product_data: { name: `EcoCycle pickup ${request.requestNumber}` },
          },
        }],
        client_reference_id: payment.paymentReference,
        metadata,
        payment_intent_data: { metadata },
        ...checkoutUrls(config.frontendUrl, payment._id),
      }, { idempotencyKey: `ecocycle-checkout-${payment._id}` });
      if (!session.id || !session.url || session.livemode !== false)
        throw new StripePaymentError('Stripe did not return a test Checkout Session.', 502, 'INVALID_STRIPE_SESSION');
      const updated = await db.collection('payments').findOneAndUpdate(
        { _id: payment._id, status: 'PENDING', provider: 'stripe', isDemo: false },
        { $set: {
          stripeCheckoutSessionId: session.id,
          providerReference: session.id,
          updatedAt: now(),
          ...(sessionId(session.payment_intent) ? { stripePaymentIntentId: sessionId(session.payment_intent) } : {}),
          ...(session.expires_at ? { expiresAt: new Date(session.expires_at * 1000) } : {}),
        } },
        { returnDocument: 'after' },
      );
      if (!updated) throw new StripePaymentError('The payment attempt changed while Checkout was being created.', 409, 'PAYMENT_STATE_CHANGED');
      return res.status(201).json({
        success: true,
        data: { paymentId: String(payment._id), paymentReference: payment.paymentReference, url: session.url, status: 'PENDING', reused: false },
      });
    } catch (error) {
      try {
        const failed = await markAttemptFailed({ db, payment, reason: 'Stripe Checkout could not be created. You can retry this payment.', now: now(), runTransaction });
        if (failed.changed)
          await notifyPaymentChange(db, {
            payment: failed.payment,
            request: failed.request,
            title: 'Payment attempt could not start',
            message: `The payment attempt for pickup ${request.requestNumber} could not be opened. You can try again.`,
            eventKey: `stripe-attempt-failed:${payment._id}`,
          });
      } catch (finalizeError) {
        logger.error('Stripe payment failure could not be finalized', { errorType: finalizeError?.name || 'UnknownError' });
      }
      logger.error('Stripe Checkout Session creation failed', { errorType: error?.name || 'UnknownError', stripeRequestId: typeof error?.requestId === 'string' ? error.requestId : undefined });
      const status = error instanceof StripePaymentError ? error.status : 502;
      return res.status(status).json({ success: false, message: 'Stripe Checkout is unavailable. Your request was not marked paid. Please retry.' });
    }
  }

  async function getCustomerPayment(req, res) {
    if (!objectIdSchema.safeParse(req.params.paymentId).success)
      return res.status(400).json({ success: false, message: 'Invalid payment ID.' });
    if (req.dataScope?.isDemo === true)
      return res.status(404).json({ success: false, message: 'Payment not found.' });
    const db = getDb();
    const payment = await db.collection('payments').findOne(stripePaymentFilter(req.params.paymentId, req.customerId, req.dataScope));
    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found.' });
    return privateResponse(res, safePayment(payment, await retryEligibility(db, payment)));
  }

  async function cancelCheckoutSession(req, res) {
    if (!objectIdSchema.safeParse(req.params.paymentId).success)
      return res.status(400).json({ success: false, message: 'Invalid payment ID.' });
    if (req.dataScope?.isDemo === true)
      return res.status(403).json({ success: false, message: 'Demo payments cannot be cancelled through Stripe.' });
    if (!z.object({}).strict().safeParse(req.body ?? {}).success)
      return res.status(400).json({ success: false, message: 'Cancellation does not accept request fields.' });
    const db = getDb();
    const payment = await db.collection('payments').findOne(stripePaymentFilter(req.params.paymentId, req.customerId, req.dataScope));
    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found.' });
    if (payment.status !== 'PENDING' || !payment.stripeCheckoutSessionId)
      return privateResponse(res, safePayment(payment, await retryEligibility(db, payment)));
    try {
      const client = getStripe();
      let session = await client.checkout.sessions.retrieve(payment.stripeCheckoutSessionId);
      if (session.status === 'open')
        session = await client.checkout.sessions.expire(payment.stripeCheckoutSessionId, {}, { idempotencyKey: `ecocycle-expire-${payment._id}` });
      if (session.status === 'expired') {
        const failed = await markAttemptFailed({ db, payment, reason: 'Checkout was cancelled or expired before payment completed.', now: now(), runTransaction });
        if (failed.changed)
          await notifyPaymentChange(db, {
            payment: failed.payment,
            request: failed.request,
            title: 'Payment attempt cancelled',
            message: `The payment attempt for pickup ${payment.requestNumber} was cancelled. You can retry from the pickup details.`,
            eventKey: `stripe-cancelled:${payment._id}`,
          });
      }
      const current = await db.collection('payments').findOne(stripePaymentFilter(req.params.paymentId, req.customerId, req.dataScope));
      return privateResponse(res, safePayment(current || payment, await retryEligibility(db, current || payment)));
    } catch (error) {
      logger.error('Stripe Checkout cancellation failed', { errorType: error?.name || 'UnknownError', stripeRequestId: typeof error?.requestId === 'string' ? error.requestId : undefined });
      return res.status(503).json({ success: false, message: 'Checkout cancellation could not be confirmed. Payment status was not changed.' });
    }
  }

  async function processStripeEvent(event) {
    const db = getDb();
    const payments = db.collection('payments');
    const requests = db.collection('collectionRequests');
    const events = db.collection('stripeWebhookEvents');
    const payload = event.data?.object;
    const paymentIntentEvent = event.type === 'payment_intent.payment_failed';
    const metadata = payload?.metadata || {};
    const rawPaymentId = metadata.paymentId;
    let payment;
    if (objectIdSchema.safeParse(rawPaymentId).success)
      payment = await payments.findOne({ _id: new mongoose.Types.ObjectId(rawPaymentId), provider: 'stripe', isDemo: false });
    if (!payment && !paymentIntentEvent && payload?.id)
      payment = await payments.findOne({ stripeCheckoutSessionId: payload.id, provider: 'stripe', isDemo: false });
    if (!payment && paymentIntentEvent && payload?.id)
      payment = await payments.findOne({ stripePaymentIntentId: payload.id, provider: 'stripe', isDemo: false });
    if (!payment) {
      await events.updateOne({ _id: event.id }, { $setOnInsert: { type: event.type, status: 'ignored', receivedAt: now(), processedAt: now() } }, { upsert: true });
      return { duplicate: false, ignored: true };
    }

    const occurredAt = new Date(Number.isFinite(event.created) ? event.created * 1000 : now().getTime());
    if (await events.findOne({ _id: event.id })) return { duplicate: true };
    let outcome;
    try {
      outcome = await runTransaction(async (session) => {
        await events.insertOne({ _id: event.id, type: event.type, status: 'processing', paymentId: payment._id, receivedAt: now() }, transactionOptions(session));

        const currentPayment = await payments.findOne({ _id: payment._id, provider: 'stripe', isDemo: false }, transactionOptions(session));
        if (!currentPayment) throw new StripePaymentError('Stripe event refers to an unknown payment.', 400, 'PAYMENT_NOT_FOUND');
        const request = await requests.findOne({
          _id: currentPayment.requestId,
          customerId: { $in: identifiers(currentPayment.customerId) },
          isDemo: { $ne: true },
          requestNumber: currentPayment.requestNumber,
        }, transactionOptions(session));
        if (!request) throw new StripePaymentError('Stripe event does not match a live pickup request.', 400, 'REQUEST_MISMATCH');

        if (paymentIntentEvent) {
          if (payload.livemode !== false || !sameId(metadata.paymentId, currentPayment._id) || metadata.requestNumber !== currentPayment.requestNumber || !sameId(metadata.requestId, currentPayment.requestId) || !sameId(metadata.customerId, currentPayment.customerId) || payload.amount !== currentPayment.amountMinor || String(payload.currency).toLowerCase() !== currentPayment.currency.toLowerCase())
            throw new StripePaymentError('Stripe PaymentIntent did not match the stored payment.', 400, 'PAYMENT_INTENT_MISMATCH');
          if (currentPayment.stripePaymentIntentId && currentPayment.stripePaymentIntentId !== payload.id)
            throw new StripePaymentError('Stripe payment intent did not match this payment.', 400, 'PAYMENT_INTENT_MISMATCH');
          const failedIntent = await payments.findOneAndUpdate(
            { _id: currentPayment._id, status: 'PENDING', provider: 'stripe', isDemo: false },
            { $set: { stripePaymentIntentId: payload.id, failureReason: 'Stripe reported a failed card attempt; Checkout remains open for retry.', updatedAt: now() }, $addToSet: { webhookEventIds: event.id } },
            { ...transactionOptions(session), returnDocument: 'after' },
          );
          await events.updateOne({ _id: event.id }, { $set: { status: 'processed', outcome: failedIntent ? 'payment_intent_failed_checkout_open' : 'stale', processedAt: now() } }, transactionOptions(session));
          return { duplicate: false, payment: failedIntent, request, transitioned: false };
        }

        if (payload.mode !== 'payment' || payload.livemode !== false || !sameId(metadata.paymentId, currentPayment._id) || metadata.requestNumber !== currentPayment.requestNumber || !sameId(metadata.requestId, currentPayment.requestId) || !sameId(metadata.customerId, currentPayment.customerId))
          throw new StripePaymentError('Stripe Checkout metadata did not match the stored payment.', 400, 'CHECKOUT_METADATA_MISMATCH');
        if (payload.amount_total !== currentPayment.amountMinor || String(payload.currency).toLowerCase() !== currentPayment.currency.toLowerCase())
          throw new StripePaymentError('Stripe Checkout amount or currency did not match the stored payment.', 400, 'CHECKOUT_AMOUNT_MISMATCH');
        if (currentPayment.stripeCheckoutSessionId && currentPayment.stripeCheckoutSessionId !== payload.id)
          throw new StripePaymentError('Stripe Checkout Session did not match the stored payment.', 400, 'CHECKOUT_SESSION_MISMATCH');

        const paymentIntentId = sessionId(payload.payment_intent);
        if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
          if (payload.payment_status !== 'paid') {
            await payments.updateOne({ _id: currentPayment._id, status: 'PENDING' }, { $set: { stripeCheckoutSessionId: payload.id, stripePaymentIntentId: paymentIntentId, updatedAt: now() }, $addToSet: { webhookEventIds: event.id } }, transactionOptions(session));
            await events.updateOne({ _id: event.id }, { $set: { status: 'processed', outcome: 'awaiting_async_payment', processedAt: now() } }, transactionOptions(session));
            return { duplicate: false, pending: true };
          }
          if (currentPayment.status === 'PAID') {
            await payments.updateOne({ _id: currentPayment._id }, { $addToSet: { webhookEventIds: event.id } }, transactionOptions(session));
            await events.updateOne({ _id: event.id }, { $set: { status: 'processed', outcome: 'already_paid', processedAt: now() } }, transactionOptions(session));
            return { duplicate: false, alreadyPaid: true };
          }
          if (currentPayment.status !== 'PENDING')
            throw new StripePaymentError('This payment attempt is no longer pending.', 409, 'STALE_PAYMENT_ATTEMPT');
          if (request.status !== 'AWAITING_PAYMENT' || request.paymentStatus !== 'PENDING' || !sameId(request.activePaymentAttemptId, currentPayment._id) || stripeAmountMinor(request.finalFee) !== currentPayment.amountMinor)
            throw new StripePaymentError('The pickup request payment state or final fee changed.', 409, 'REQUEST_PAYMENT_STATE_MISMATCH');
          const updatedRequest = await requests.findOneAndUpdate(
            { _id: request._id, isDemo: { $ne: true }, status: 'AWAITING_PAYMENT', paymentStatus: 'PENDING', activePaymentAttemptId: currentPayment._id, finalFee: request.finalFee },
            {
              $set: { status: 'PAID', paymentStatus: 'PAID', paidAt: occurredAt, updatedAt: occurredAt },
              $unset: { activePaymentAttemptId: '' },
              $push: { statusHistory: { previousStatus: 'AWAITING_PAYMENT', status: 'PAID', at: occurredAt, actorId: 'stripe-webhook' } },
            },
            { ...transactionOptions(session), returnDocument: 'after' },
          );
          if (!updatedRequest) throw new StripePaymentError('The pickup request changed while payment was being verified.', 409, 'REQUEST_PAYMENT_RACE');
          const updatedPayment = await payments.findOneAndUpdate(
            { _id: currentPayment._id, status: 'PENDING', provider: 'stripe', isDemo: false },
            { $set: { status: 'PAID', stripeCheckoutSessionId: payload.id, stripePaymentIntentId: paymentIntentId, providerReference: payload.id, paymentMethod: 'Stripe Checkout', verifiedAt: occurredAt, updatedAt: occurredAt }, $addToSet: { webhookEventIds: event.id } },
            { ...transactionOptions(session), returnDocument: 'after' },
          );
          if (!updatedPayment) throw new StripePaymentError('The payment attempt changed while verification was being saved.', 409, 'PAYMENT_STATE_RACE');
          await events.updateOne({ _id: event.id }, { $set: { status: 'processed', outcome: 'paid', processedAt: now() } }, transactionOptions(session));
          return { duplicate: false, payment: updatedPayment, request: updatedRequest, transitioned: true };
        }

        if (event.type === 'checkout.session.async_payment_failed' || event.type === 'checkout.session.expired') {
          const reason = event.type === 'checkout.session.expired' ? 'Stripe Checkout expired before payment completed.' : 'Stripe reported that the delayed payment failed.';
          if (currentPayment.status === 'PENDING') {
            const failedPayment = await payments.findOneAndUpdate(
              { _id: currentPayment._id, status: 'PENDING', provider: 'stripe', isDemo: false },
              { $set: { status: 'FAILED', failureReason: reason, stripeCheckoutSessionId: payload.id, stripePaymentIntentId: paymentIntentId, updatedAt: now() }, $addToSet: { webhookEventIds: event.id } },
              { ...transactionOptions(session), returnDocument: 'after' },
            );
            const failedRequest = await requests.findOneAndUpdate(
              { _id: request._id, status: 'AWAITING_PAYMENT', paymentStatus: 'PENDING', activePaymentAttemptId: currentPayment._id },
              { $set: { paymentStatus: 'FAILED', updatedAt: now() }, $unset: { activePaymentAttemptId: '' } },
              { ...transactionOptions(session), returnDocument: 'after' },
            );
            if (!failedPayment || !failedRequest) throw new StripePaymentError('The failed Stripe attempt no longer matches the current request.', 409, 'STALE_PAYMENT_ATTEMPT');
            await events.updateOne({ _id: event.id }, { $set: { status: 'processed', outcome: 'failed', processedAt: now() } }, transactionOptions(session));
            return { duplicate: false, payment: failedPayment, request: failedRequest, transitioned: true };
          }
          await payments.updateOne({ _id: currentPayment._id }, { $addToSet: { webhookEventIds: event.id } }, transactionOptions(session));
          await events.updateOne({ _id: event.id }, { $set: { status: 'processed', outcome: 'stale', processedAt: now() } }, transactionOptions(session));
          return { duplicate: false, transitioned: false };
        }
        return { duplicate: false, ignored: true };
      });
    } catch (error) {
      if (error?.code === 11000 && await events.findOne({ _id: event.id })) return { duplicate: true };
      throw error;
    }

    if (outcome?.transitioned && outcome.payment && outcome.request) {
      const paid = outcome.payment.status === 'PAID';
      await notifyPaymentChange(db, {
        payment: outcome.payment,
        request: outcome.request,
        title: paid ? 'Payment confirmed' : 'Payment status updated',
        message: paid
          ? `Payment for pickup ${outcome.request.requestNumber} was verified. Recycling is now available.`
          : `Payment for pickup ${outcome.request.requestNumber} failed or expired. You can retry the payment.`,
        eventKey: `stripe-payment-status:${outcome.payment._id}:${outcome.payment.status}`,
      });
    }
    return outcome || { duplicate: false, ignored: true };
  }

  async function stripeWebhook(req, res) {
    let config;
    try {
      config = getConfig();
    } catch {
      return res.status(503).json({ success: false, message: 'Stripe test webhooks are not configured.' });
    }
    if (!config.checkoutAvailable || !config.webhookSecret)
      return res.status(503).json({ success: false, message: 'Configure Stripe test credentials and STRIPE_WEBHOOK_SECRET before forwarding events.' });
    if (!Buffer.isBuffer(req.body))
      return res.status(400).json({ success: false, message: 'Stripe webhook requires the original request body.' });
    const signature = req.get('stripe-signature');
    if (!signature) return res.status(400).json({ success: false, message: 'Missing Stripe signature.' });
    let event;
    try {
      event = getStripe().webhooks.constructEvent(req.body, signature, config.webhookSecret);
    } catch {
      return res.status(400).json({ success: false, message: 'Invalid Stripe webhook signature.' });
    }
    if (!supportedEvents.has(event.type))
      return res.json({ received: true, ignored: true });
    try {
      const result = await processStripeEvent(event);
      return res.status(200).json({ received: true, duplicate: result.duplicate === true, ignored: result.ignored === true });
    } catch (error) {
      const status = error instanceof StripePaymentError ? error.status : 500;
      if (status >= 500)
        logger.error('Stripe webhook processing failed', { errorType: error?.name || 'UnknownError', eventType: event.type });
      return res.status(status).json({ success: false, message: status >= 500 ? 'Stripe webhook processing failed.' : error.message });
    }
  }

  return { createCheckoutSession, getCustomerPayment, cancelCheckoutSession, stripeWebhook, processStripeEvent };
}

const handlers = createStripePaymentHandlers();
export const createCustomerCheckoutSession = handlers.createCheckoutSession;
export const getCustomerStripePayment = handlers.getCustomerPayment;
export const cancelCustomerCheckoutSession = handlers.cancelCheckoutSession;
export const handleStripeWebhook = handlers.stripeWebhook;
export const processStripeEvent = handlers.processStripeEvent;
