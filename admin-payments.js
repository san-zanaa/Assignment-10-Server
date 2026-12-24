import mongoose from 'mongoose';
import { z } from 'zod';
import { optionalDateQuery } from './admin-query.js';
import { identifiers } from './customer-dashboard.js';

const pageSize = 15;
export const adminPaymentQuerySchema = z.object({
  search: z.string().trim().max(100).default(''),
  status: z.enum(['ALL', 'UNPAID', 'PENDING', 'PAID', 'FAILED']).default('ALL'),
  method: z.string().trim().max(60).default('ALL'),
  from: optionalDateQuery,
  to: optionalDateQuery,
  sort: z.enum(['date_desc', 'date_asc', 'amount_desc', 'amount_asc']).default('date_desc'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict().refine((query) => !query.from || !query.to || query.from <= query.to, 'Invalid date range');

function response(res, data) { res.set('Cache-Control', 'private, no-store'); return res.json({ success: true, data }); }
function invalid(res) { return res.status(400).json({ success: false, message: 'Invalid payment filters' }); }
function localDateParts(date) {
  return Object.fromEntries(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date).map(({ type, value }) => [type, value]));
}
function dayStart() { const parts = localDateParts(new Date()); return new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00+06:00`); }
function monthStart() { const parts = localDateParts(new Date()); return new Date(`${parts.year}-${parts.month}-01T00:00:00+06:00`); }
function safePayment(payment, customer) {
  return {
    isDemo: payment.isDemo === true,
    id: String(payment._id),
    transactionId: payment.transactionId || payment.providerTransactionId || String(payment._id),
    requestNumber: typeof payment.requestNumber === 'string' ? payment.requestNumber : '',
    customer: { name: customer?.name || 'Customer', email: customer?.email || '' },
    amount: typeof payment.amount === 'number' && Number.isFinite(payment.amount) ? payment.amount : 0,
    paymentMethod: typeof payment.paymentMethod === 'string' ? payment.paymentMethod : 'Not recorded',
    paymentProvider: typeof payment.provider === 'string' ? payment.provider : (typeof payment.paymentMethod === 'string' ? payment.paymentMethod : 'Not recorded'),
    status: ['UNPAID', 'PENDING', 'PAID', 'FAILED'].includes(payment.status) ? payment.status : 'UNPAID',
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
    verifiedAt: payment.verifiedAt,
    amountMinor: payment.amountMinor,
    currency: payment.currency || 'BDT',
    stripeCheckoutSessionId: payment.stripeCheckoutSessionId,
    stripePaymentIntentId: payment.stripePaymentIntentId,
    attemptNumber: payment.attemptNumber,
    expiresAt: payment.expiresAt,
    webhookEventIds: Array.isArray(payment.webhookEventIds) ? payment.webhookEventIds : [],
    failureReason: typeof payment.failureReason === 'string' ? payment.failureReason : undefined,
    providerReference: typeof payment.providerReference === 'string' ? payment.providerReference : undefined,
  };
}

async function customerMap(db, payments, scope) {
  const ids = [...new Set(payments.map((item) => String(item.customerId ?? '')).filter(Boolean))];
  if (!ids.length) return new Map();
  const users = await db.collection('user').find({ ...scope, _id: { $in: ids.flatMap(identifiers) } }, { projection: { name: 1, email: 1 } }).toArray();
  return new Map(users.map((user) => [String(user._id), user]));
}

export async function listAdminPayments(req, res) {
  const parsed = adminPaymentQuerySchema.safeParse(req.query);
  if (!parsed.success) return invalid(res);
  const query = parsed.data;
  const db = mongoose.connection.db;
  const payments = db.collection('payments');
  const filter = { ...req.dataScope };
  if (query.status !== 'ALL') filter.status = query.status;
  if (query.method !== 'ALL') filter.paymentMethod = query.method;
  if (query.from || query.to) {
    filter.createdAt = {};
    if (query.from) filter.createdAt.$gte = new Date(`${query.from}T00:00:00+06:00`);
    if (query.to) filter.createdAt.$lt = new Date(new Date(`${query.to}T00:00:00+06:00`).getTime() + 86400000);
  }
  if (query.search) {
    const expression = new RegExp(RegExp.escape(query.search), 'i');
    const alternatives = [{ transactionId: expression }, { providerTransactionId: expression }, { requestNumber: expression }, { stripeCheckoutSessionId: expression }, { stripePaymentIntentId: expression }, { paymentReference: expression }];
    const users = await db.collection('user').find({ ...req.dataScope, $or: [{ name: expression }, { email: expression }] }, { projection: { _id: 1 }, limit: 500 }).toArray();
    if (users.length) alternatives.push({ customerId: { $in: users.flatMap((user) => identifiers(String(user._id))) } });
    if (mongoose.isObjectIdOrHexString(query.search)) alternatives.push({ _id: new mongoose.Types.ObjectId(query.search) });
    filter.$or = alternatives;
  }
  const paidVerified = { status: 'PAID', verifiedAt: { $type: 'date' }, amount: { $type: 'number', $gte: 0 } };
  const [total, summaryRows, revenueMethodRows, unpaidRequests, methods, rows] = await Promise.all([
    payments.countDocuments(filter),
    payments.aggregate([{ $match: req.dataScope }, { $group: { _id: null,
      totalPayments: { $sum: 1 },
      totalRevenue: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'PAID'] }, { $eq: [{ $type: '$verifiedAt' }, 'date'] }, { $gte: ['$amount', 0] }] }, '$amount', 0] } },
      successfulPayments: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'PAID'] }, { $eq: [{ $type: '$verifiedAt' }, 'date'] }] }, 1, 0] } },
      pendingPayments: { $sum: { $cond: [{ $in: ['$status', ['UNPAID', 'PENDING']] }, 1, 0] } },
      failedPayments: { $sum: { $cond: [{ $eq: ['$status', 'FAILED'] }, 1, 0] } },
      todayRevenue: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'PAID'] }, { $eq: [{ $type: '$verifiedAt' }, 'date'] }, { $gte: ['$verifiedAt', dayStart()] }] }, '$amount', 0] } },
      monthRevenue: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'PAID'] }, { $eq: [{ $type: '$verifiedAt' }, 'date'] }, { $gte: ['$verifiedAt', monthStart()] }] }, '$amount', 0] } },
    } }]).toArray(),
    payments.aggregate([
      { $match: { ...req.dataScope, ...paidVerified, paymentMethod: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$paymentMethod', amount: { $sum: '$amount' } } },
      { $sort: { amount: -1, _id: 1 } },
    ]).toArray(),
    db.collection('collectionRequests').countDocuments({ ...req.dataScope, paymentStatus: 'UNPAID' }),
    payments.distinct('paymentMethod', { ...req.dataScope, paymentMethod: { $type: 'string', $ne: '' } }),
    payments.find(filter, { projection: { customerId: 1, isDemo: 1, requestId: 1, requestNumber: 1, paymentReference: 1, provider: 1, transactionId: 1, providerTransactionId: 1, stripeCheckoutSessionId: 1, stripePaymentIntentId: 1, amount: 1, amountMinor: 1, currency: 1, paymentMethod: 1, status: 1, attemptNumber: 1, createdAt: 1, updatedAt: 1, verifiedAt: 1, expiresAt: 1, webhookEventIds: 1, failureReason: 1, providerReference: 1 } })
      .sort(query.sort === 'date_asc' ? { createdAt: 1, _id: 1 } : query.sort === 'amount_asc' ? { amount: 1, _id: 1 } : query.sort === 'amount_desc' ? { amount: -1, _id: -1 } : { createdAt: -1, _id: -1 })
      .skip((query.page - 1) * pageSize).limit(pageSize).toArray(),
  ]);
  const row = summaryRows[0] || { totalPayments: 0, totalRevenue: 0, successfulPayments: 0, pendingPayments: 0, failedPayments: 0, todayRevenue: 0, monthRevenue: 0 };
  const customers = await customerMap(db, rows, req.dataScope);
  return response(res, {
    stats: { totalPayments: row.totalPayments, totalRevenue: row.totalRevenue, successfulPayments: row.successfulPayments, pendingPayments: row.pendingPayments, failedPayments: row.failedPayments, unpaidRequests, todayRevenue: row.todayRevenue, monthRevenue: row.monthRevenue, revenueByMethod: revenueMethodRows.map((item) => ({ method: item._id, amount: item.amount })) },
    methods: methods.sort(), payments: rows.map((payment) => safePayment(payment, customers.get(String(payment.customerId)))),
    total, page: query.page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
}

export async function getAdminPayment(req, res) {
  if (!mongoose.isObjectIdOrHexString(req.params.paymentId)) return res.status(400).json({ success: false, message: 'Invalid payment ID' });
  const db = mongoose.connection.db;
  const payment = await db.collection('payments').findOne({ ...req.dataScope, _id: new mongoose.Types.ObjectId(req.params.paymentId) }, { projection: { customerId: 1, isDemo: 1, requestId: 1, requestNumber: 1, paymentReference: 1, provider: 1, transactionId: 1, providerTransactionId: 1, stripeCheckoutSessionId: 1, stripePaymentIntentId: 1, amount: 1, amountMinor: 1, currency: 1, paymentMethod: 1, status: 1, attemptNumber: 1, createdAt: 1, updatedAt: 1, verifiedAt: 1, expiresAt: 1, webhookEventIds: 1, failureReason: 1, providerReference: 1 } });
  if (!payment) return res.status(404).json({ success: false, message: 'Payment not found' });
  const [customer, request] = await Promise.all([
    db.collection('user').findOne({ ...req.dataScope, _id: { $in: identifiers(String(payment.customerId ?? '')) } }, { projection: { name: 1, email: 1 } }),
    payment.requestNumber ? db.collection('collectionRequests').findOne({ ...req.dataScope, requestNumber: payment.requestNumber }, { projection: { isDemo: 1, requestNumber: 1, status: 1, paymentStatus: 1, finalFee: 1, createdAt: 1, pickup: 1 } }) : null,
  ]);
  const data = safePayment(payment, customer);
  data.updatedAt = payment.updatedAt;
  data.customer = { name: customer?.name || 'Customer', email: customer?.email || '' };
  data.request = request ? { requestNumber: request.requestNumber, status: request.status, paymentStatus: request.paymentStatus, finalFee: request.finalFee, createdAt: request.createdAt, pickup: { serviceAreaName: request.pickup?.serviceAreaName, preferredDate: request.pickup?.preferredDate, preferredTime: request.pickup?.preferredTime } } : null;
  return response(res, data);
}
