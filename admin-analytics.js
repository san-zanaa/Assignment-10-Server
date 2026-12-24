import mongoose from 'mongoose';
import { z } from 'zod';
import { adminRecyclingBaseStages } from './admin-recycling.js';

export const adminAnalyticsQuerySchema = z.object({
  period: z.enum(['7d', '30d', '90d', 'year', 'custom']).default('30d'),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
}).strict().refine((query) => query.period !== 'custom' || Boolean(query.from && query.to), 'Choose both custom date bounds')
  .refine((query) => !query.from || !query.to || query.from <= query.to, 'Start date must be on or before end date');

function dhakaDate(date) {
  const fields = Object.fromEntries(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date).map(({ type, value }) => [type, value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}
export function resolveAnalyticsRange(query, now = new Date()) {
  if (query.period === 'custom') return { from: query.from, to: query.to };
  const today = dhakaDate(now);
  const start = new Date(`${today}T00:00:00+06:00`);
  if (query.period === 'year') return { from: `${today.slice(0, 4)}-01-01`, to: today };
  const days = query.period === '7d' ? 6 : query.period === '90d' ? 89 : 29;
  start.setDate(start.getDate() - days);
  return { from: dhakaDate(start), to: today };
}
export function calculateRecyclingRate(recyclableWeight, collectedWeight) {
  return Number.isFinite(recyclableWeight) && recyclableWeight >= 0 && Number.isFinite(collectedWeight) && collectedWeight > 0
    ? Number((recyclableWeight * 100 / collectedWeight).toFixed(1))
    : 0;
}
export function verifiedPaymentRevenue(payments, from, to) {
  const start = new Date(`${from}T00:00:00+06:00`).getTime();
  const end = new Date(new Date(`${to}T00:00:00+06:00`).getTime() + 86400000).getTime();
  return payments.reduce((total, payment) => payment.status === 'PAID' && payment.verifiedAt instanceof Date && payment.verifiedAt.getTime() >= start && payment.verifiedAt.getTime() < end && typeof payment.amount === 'number' && Number.isFinite(payment.amount) && payment.amount >= 0 ? total + payment.amount : total, 0);
}
function dateFilter(from, to, field) { return { [field]: { $gte: new Date(`${from}T00:00:00+06:00`), $lt: new Date(new Date(`${to}T00:00:00+06:00`).getTime() + 86400000) } }; }
function privateResponse(res, data) { res.set('Cache-Control', 'private, no-store'); return res.json({ success: true, data }); }
const validNumber = (field) => ({ $convert: { input: field, to: 'double', onError: -1, onNull: -1 } });
const validActual = { $and: [{ $isNumber: '$actualWeight' }, { $gte: ['$actualWeight', 0] }, { $lte: ['$actualWeight', 10000] }, { $eq: ['$actualWeight', { $round: ['$actualWeight', 2] }] }] };
const validSplit = { $and: [
  validActual,
  { $in: ['$processingStatus', ['PENDING', 'PROCESSED']] },
  { $gte: [validNumber('$recyclableWeight'), 0] }, { $gte: [validNumber('$nonRecyclableWeight'), 0] },
  { $lte: [validNumber('$recyclableWeight'), 10000] }, { $lte: [validNumber('$nonRecyclableWeight'), 10000] },
  { $eq: [validNumber('$recyclableWeight'), { $round: [validNumber('$recyclableWeight'), 2] }] },
  { $eq: [validNumber('$nonRecyclableWeight'), { $round: [validNumber('$nonRecyclableWeight'), 2] }] },
  { $eq: [validNumber('$actualWeight'), { $round: [validNumber('$actualWeight'), 2] }] },
  { $eq: [{ $round: [{ $add: [validNumber('$recyclableWeight'), validNumber('$nonRecyclableWeight')] }, 2] }, { $round: [validNumber('$actualWeight'), 2] }] },
] };

function collectionPipelines(from, to, scope) {
  const base = [...adminRecyclingBaseStages(scope), { $match: dateFilter(from, to, 'collectionDate') }];
  return {
    overview: [...base, { $group: {
      _id: null,
      totalCollectedWeight: { $sum: { $cond: [validActual, '$actualWeight', 0] } },
      recyclableWeight: { $sum: { $cond: [validSplit, { $convert: { input: '$recyclableWeight', to: 'double', onError: 0, onNull: 0 } }, 0] } },
      nonRecyclableWeight: { $sum: { $cond: [validSplit, { $convert: { input: '$nonRecyclableWeight', to: 'double', onError: 0, onNull: 0 } }, 0] } },
      categoriesProcessed: { $sum: { $cond: [{ $and: [validSplit, { $eq: ['$processingStatus', 'PROCESSED'] }] }, 1, 0] } },
    } }],
    categoryBreakdown: [...base, { $group: { _id: { $ifNull: ['$categoryName', 'Unspecified category'] }, actualWeight: { $sum: { $cond: [validActual, '$actualWeight', 0] } }, recyclableWeight: { $sum: { $cond: [validSplit, { $convert: { input: '$recyclableWeight', to: 'double', onError: 0, onNull: 0 } }, 0] } }, nonRecyclableWeight: { $sum: { $cond: [validSplit, { $convert: { input: '$nonRecyclableWeight', to: 'double', onError: 0, onNull: 0 } }, 0] } } } }, { $sort: { actualWeight: -1, _id: 1 } }],
    serviceAreaBreakdown: [...base, { $group: { _id: { $ifNull: ['$pickup.serviceAreaName', 'Unspecified area'] }, actualWeight: { $sum: { $cond: [validActual, '$actualWeight', 0] } }, recyclableWeight: { $sum: { $cond: [validSplit, { $convert: { input: '$recyclableWeight', to: 'double', onError: 0, onNull: 0 } }, 0] } } } }, { $sort: { actualWeight: -1, _id: 1 } }],
    monthly: [...base, { $group: { _id: { $dateToString: { date: '$collectionDate', format: '%Y-%m', timezone: 'Asia/Dhaka' } }, actualWeight: { $sum: { $cond: [validActual, '$actualWeight', 0] } }, recyclableWeight: { $sum: { $cond: [validSplit, { $convert: { input: '$recyclableWeight', to: 'double', onError: 0, onNull: 0 } }, 0] } } } }, { $sort: { _id: 1 } }],
    operators: [...base, { $match: { 'operator.id': { $type: 'string' } } }, { $group: { _id: { id: '$operator.id', name: '$operator.name', requestNumber: '$requestNumber' }, status: { $max: '$status' }, actualWeight: { $sum: { $cond: [validActual, '$actualWeight', 0] } } } }, { $group: { _id: { id: '$_id.id', name: '$_id.name' }, requestCount: { $sum: 1 }, completedRequestCount: { $sum: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, 1, 0] } }, actualWeight: { $sum: '$actualWeight' } } }, { $sort: { actualWeight: -1, '_id.name': 1 } }],
  };
}

function timelineStages(from, to, dateField = 'createdAt') {
  return [{ $match: dateFilter(from, to, dateField) }, { $group: { _id: { $dateToString: { date: `$${dateField}`, format: '%Y-%m-%d', timezone: 'Asia/Dhaka' } }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }];
}
function completionStages(from, to) {
  const datesFor = (status) => ({
    $map: {
      input: {
        $filter: {
          input: '$events',
          as: 'event',
          cond: {
            $and: [
              { $eq: ['$$event.status', status] },
              { $eq: [{ $type: '$$event.at' }, 'date'] },
            ],
          },
        },
      },
      as: 'event',
      in: '$$event.at',
    },
  });
  return [
    { $match: { status: 'COMPLETED' } },
    { $project: { statusHistory: 1, createdAt: 1 } },
    { $project: { events: { $cond: [{ $isArray: '$statusHistory' }, '$statusHistory', []] }, createdAt: 1 } },
    { $project: { requested: { $ifNull: [{ $arrayElemAt: [datesFor('REQUESTED'), 0] }, '$createdAt'] }, completed: { $arrayElemAt: [datesFor('COMPLETED'), -1] } } },
    { $match: { ...dateFilter(from, to, 'completed'), requested: { $type: 'date' } } },
    { $project: { durationHours: { $divide: [{ $subtract: ['$completed', '$requested'] }, 3600000] } } },
    { $match: { durationHours: { $gte: 0 } } },
    { $group: { _id: null, averageHours: { $avg: '$durationHours' }, sampleSize: { $sum: 1 } } },
  ];
}

export async function getAdminAnalytics(req, res) {
  const parsed = adminAnalyticsQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Invalid analytics date range' });
  const range = resolveAnalyticsRange(parsed.data);
  const db = mongoose.connection.db;
  const requests = db.collection('collectionRequests');
  const users = db.collection('user');
  const payments = db.collection('payments');
  const scope = req.dataScope;
  const requestDate = { ...scope, ...dateFilter(range.from, range.to, 'createdAt') };
  const collections = collectionPipelines(range.from, range.to, scope);
  const [userCounts, requestSummary, requestStatuses, categoryRequests, areaRequests, requestTrend, customerActivity, completion, collectionOverview, collectionCategories, collectionAreas, collectionTrend, operatorRows, operatorAssignments, revenueStats, revenueMethods, revenueTrend, revenueMonthly, customerTrend, activeOperatorCount] = await Promise.all([
    users.aggregate([{ $match: scope }, { $facet: {
      customers: [{ $match: { role: { $in: ['customer', null] } } }, { $count: 'count' }],
      activeCustomers: [{ $match: { role: { $in: ['customer', null] }, active: { $ne: false }, banned: { $ne: true } } }, { $count: 'count' }],
      operators: [{ $match: { role: 'operator' } }, { $count: 'count' }],
      activeOperators: [{ $match: { role: 'operator', active: { $ne: false }, banned: { $ne: true } } }, { $count: 'count' }],
    } }]).toArray(),
    requests.aggregate([{ $match: requestDate }, { $group: { _id: null, total: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, 1, 0] } }, rejected: { $sum: { $cond: [{ $eq: ['$status', 'REJECTED'] }, 1, 0] } }, cancelled: { $sum: { $cond: [{ $eq: ['$status', 'CANCELLED'] }, 1, 0] } }, pending: { $sum: { $cond: [{ $in: ['$status', ['REQUESTED', 'APPROVED', 'SCHEDULED', 'COLLECTED', 'AWAITING_PAYMENT']] }, 1, 0] } }, assigned: { $sum: { $cond: [{ $eq: [{ $type: '$operator.id' }, 'string'] }, 1, 0] } } } }]).toArray(),
    requests.aggregate([{ $match: requestDate }, { $group: { _id: '$status', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }]).toArray(),
    requests.aggregate([{ $match: requestDate }, { $unwind: '$categories' }, { $group: { _id: { $ifNull: ['$categories.categoryName', 'Unspecified category'] }, count: { $sum: 1 }, estimatedWeight: { $sum: { $cond: [{ $and: [{ $isNumber: '$categories.estimatedWeight' }, { $gte: ['$categories.estimatedWeight', 0] }, { $lte: ['$categories.estimatedWeight', 10000] }] }, '$categories.estimatedWeight', 0] } } } }, { $sort: { count: -1, _id: 1 } }]).toArray(),
    requests.aggregate([{ $match: requestDate }, { $group: { _id: { $ifNull: ['$pickup.serviceAreaName', 'Unspecified area'] }, count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }]).toArray(),
    requests.aggregate([{ $match: scope }, ...timelineStages(range.from, range.to)]).toArray(),
    requests.aggregate([{ $match: { ...requestDate, customerId: { $exists: true } } }, { $group: { _id: '$customerId', requests: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, 1, 0] } } } }, { $group: { _id: null, customersWithRequests: { $sum: 1 }, completedCustomers: { $sum: { $cond: [{ $gt: ['$completed', 0] }, 1, 0] } }, repeatCustomers: { $sum: { $cond: [{ $gt: ['$requests', 1] }, 1, 0] } } } }]).toArray(),
    requests.aggregate([{ $match: scope }, ...completionStages(range.from, range.to)]).toArray(),
    requests.aggregate(collections.overview).toArray(),
    requests.aggregate(collections.categoryBreakdown).toArray(),
    requests.aggregate(collections.serviceAreaBreakdown).toArray(),
    requests.aggregate(collections.monthly).toArray(),
    requests.aggregate(collections.operators).toArray(),
    requests.aggregate([{ $match: { ...requestDate, 'operator.id': { $type: 'string' } } }, { $group: { _id: { id: '$operator.id', name: '$operator.name' }, assignedRequestCount: { $sum: 1 }, completedRequestCount: { $sum: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, 1, 0] } } } }, { $sort: { completedRequestCount: -1, assignedRequestCount: -1, '_id.name': 1 } }]).toArray(),
    payments.aggregate([{ $match: scope }, { $facet: {
      attempts: [{ $match: requestDate }, { $group: { _id: null, successful: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'PAID'] }, { $eq: [{ $type: '$verifiedAt' }, 'date'] }] }, 1, 0] } }, pending: { $sum: { $cond: [{ $in: ['$status', ['UNPAID', 'PENDING']] }, 1, 0] } }, failed: { $sum: { $cond: [{ $eq: ['$status', 'FAILED'] }, 1, 0] } } } }],
      revenue: [{ $match: { status: 'PAID', verifiedAt: dateFilter(range.from, range.to, 'verifiedAt').verifiedAt, amount: { $type: 'number', $gte: 0 } } }, { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } }],
    } }]).toArray(),
    payments.aggregate([{ $match: { ...scope, status: 'PAID', verifiedAt: dateFilter(range.from, range.to, 'verifiedAt').verifiedAt, amount: { $type: 'number', $gte: 0 }, paymentMethod: { $type: 'string' } } }, { $group: { _id: '$paymentMethod', amount: { $sum: '$amount' }, count: { $sum: 1 } } }, { $sort: { amount: -1, _id: 1 } }]).toArray(),
    payments.aggregate([{ $match: { ...scope, status: 'PAID', verifiedAt: dateFilter(range.from, range.to, 'verifiedAt').verifiedAt, amount: { $type: 'number', $gte: 0 } } }, { $group: { _id: { $dateToString: { date: '$verifiedAt', format: '%Y-%m-%d', timezone: 'Asia/Dhaka' } }, amount: { $sum: '$amount' }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
    payments.aggregate([{ $match: { ...scope, status: 'PAID', verifiedAt: dateFilter(range.from, range.to, 'verifiedAt').verifiedAt, amount: { $type: 'number', $gte: 0 } } }, { $group: { _id: { $dateToString: { date: '$verifiedAt', format: '%Y-%m', timezone: 'Asia/Dhaka' } }, amount: { $sum: '$amount' }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
    users.aggregate([{ $match: { role: { $in: ['customer', null] }, ...requestDate } }, { $group: { _id: { $dateToString: { date: '$createdAt', format: '%Y-%m-%d', timezone: 'Asia/Dhaka' } }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
    users.countDocuments({ ...scope, role: 'operator', active: { $ne: false }, banned: { $ne: true } }),
  ]);
  const user = userCounts[0] ?? {};
  const reqStats = requestSummary[0] ?? {};
  const collection = collectionOverview[0] ?? {};
  const revenue = revenueStats[0] ?? { attempts: [], revenue: [] };
  const paid = revenue.revenue[0] ?? { amount: 0, count: 0 };
  const attempts = revenue.attempts[0] ?? { successful: 0, pending: 0, failed: 0 };
  const totalCollected = collection.totalCollectedWeight ?? 0;
  const totalRecyclable = collection.recyclableWeight ?? 0;
  const operatorWeights = new Map(operatorRows.map((item) => [item._id.id, item.actualWeight]));
  const operatorPerformance = operatorAssignments.map((item) => ({ id: item._id.id, name: item._id.name || 'Operator', assignedRequestCount: item.assignedRequestCount, completedRequestCount: item.completedRequestCount, actualCollectedWeight: operatorWeights.get(item._id.id) ?? 0 }));
  const knownOperatorIds = new Set(operatorPerformance.map((item) => item.id));
  for (const item of operatorRows) if (!knownOperatorIds.has(item._id.id)) operatorPerformance.push({ id: item._id.id, name: item._id.name || 'Operator', assignedRequestCount: 0, completedRequestCount: item.completedRequestCount, actualCollectedWeight: item.actualWeight });
  return privateResponse(res, {
    isDemo: scope?.isDemo === true,
    range,
    overview: {
      totalCustomers: user.customers?.[0]?.count ?? 0,
      activeCustomers: user.activeCustomers?.[0]?.count ?? 0,
      totalOperators: user.operators?.[0]?.count ?? 0,
      activeOperators: activeOperatorCount,
      totalPickupRequests: reqStats.total ?? 0,
      completedPickupRequests: reqStats.completed ?? 0,
      pendingPickupRequests: reqStats.pending ?? 0,
      totalCollectedWeight: totalCollected,
      totalRecyclableWeight: totalRecyclable,
      recyclingRate: calculateRecyclingRate(totalRecyclable, totalCollected),
      totalVerifiedRevenue: paid.amount,
    },
    requests: { byStatus: requestStatuses.map((item) => ({ status: item._id || 'Unspecified', count: item.count })), byCategory: categoryRequests.map((item) => ({ category: item._id, requests: item.count, estimatedWeight: item.estimatedWeight })), byServiceArea: areaRequests.map((item) => ({ serviceArea: item._id, requests: item.count })), trend: requestTrend.map((item) => ({ date: item._id, count: item.count })), outcomes: { completed: reqStats.completed ?? 0, rejected: reqStats.rejected ?? 0, cancelled: reqStats.cancelled ?? 0 }, averageCompletionHours: completion[0]?.averageHours ?? null, completionSampleSize: completion[0]?.sampleSize ?? 0 },
    collections: { totalActualWeight: totalCollected, totalEstimatedWeight: categoryRequests.reduce((sum, item) => sum + (item.estimatedWeight || 0), 0), categories: collectionCategories.map((item) => ({ category: item._id, actualWeight: item.actualWeight, recyclableWeight: item.recyclableWeight, nonRecyclableWeight: item.nonRecyclableWeight })), byServiceArea: collectionAreas.map((item) => ({ serviceArea: item._id, actualWeight: item.actualWeight, recyclableWeight: item.recyclableWeight })), monthly: collectionTrend.map((item) => ({ month: item._id, actualWeight: item.actualWeight, recyclableWeight: item.recyclableWeight })), recyclableWeight: totalRecyclable, nonRecyclableWeight: collection.nonRecyclableWeight ?? 0, categoriesProcessed: collection.categoriesProcessed ?? 0 },
    payments: { verifiedRevenue: paid.amount, successfulCount: paid.count, pendingCount: attempts.pending, failedCount: attempts.failed, byMethod: revenueMethods.map((item) => ({ method: item._id, amount: item.amount, count: item.count })), daily: revenueTrend.map((item) => ({ date: item._id, amount: item.amount, count: item.count })), monthly: revenueMonthly.map((item) => ({ month: item._id, amount: item.amount, count: item.count })) },
    operators: { total: user.operators?.[0]?.count ?? 0, active: activeOperatorCount, assignedRequests: reqStats.assigned ?? 0, performance: operatorPerformance.map(({ name, assignedRequestCount, completedRequestCount, actualCollectedWeight }) => ({ name, assignedRequestCount, completedRequestCount, actualCollectedWeight })) },
    customers: { total: user.customers?.[0]?.count ?? 0, active: user.activeCustomers?.[0]?.count ?? 0, withRequests: customerActivity[0]?.customersWithRequests ?? 0, withCompletedRequests: customerActivity[0]?.completedCustomers ?? 0, repeatRequestCustomers: customerActivity[0]?.repeatCustomers ?? 0, registrations: customerTrend.map((item) => ({ date: item._id, count: item.count })) },
  });
}
