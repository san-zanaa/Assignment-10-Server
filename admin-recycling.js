import mongoose from 'mongoose';
import { z } from 'zod';

const pageSize = 15;
const maximumWeightKg = 10000;
const statuses = ['COLLECTED', 'AWAITING_PAYMENT', 'PAID', 'COMPLETED'];
export const adminRecyclingQuerySchema = z.object({
  search: z.string().trim().max(100).default(''),
  category: z.string().trim().max(120).default('ALL'),
  processingStatus: z.enum(['ALL', 'PENDING', 'PROCESSED']).default('ALL'),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  sort: z.enum(['date_desc', 'date_asc', 'weight_desc', 'weight_asc']).default('date_desc'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict().refine((query) => !query.from || !query.to || query.from <= query.to, 'Invalid date range');

function response(res, data) { res.set('Cache-Control', 'private, no-store'); return res.json({ success: true, data }); }
function validWeight(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maximumWeightKg && Math.abs(Math.round(value * 100) / 100 - value) < 1e-8; }
function balanced(category) { return ['PENDING', 'PROCESSED'].includes(category.processingStatus) && validWeight(category.actualWeight) && validWeight(category.recyclableWeight) && validWeight(category.nonRecyclableWeight) && Math.round(category.recyclableWeight * 100) + Math.round(category.nonRecyclableWeight * 100) === Math.round(category.actualWeight * 100); }
export function summarizeAdminRecycling(records) {
  let collected = 0; let recyclable = 0; let nonRecyclable = 0; let processed = 0;
  const categoryTotals = new Map(); const months = new Map();
  for (const record of records) {
    if (!validWeight(record.actualWeight)) continue;
    const actual = Math.round(record.actualWeight * 100);
    collected += actual;
    const name = typeof record.categoryName === 'string' && record.categoryName.trim() ? record.categoryName.trim() : 'Unspecified category';
    const totals = categoryTotals.get(name) ?? { category: name, actual: 0, recyclable: 0, nonRecyclable: 0 };
    totals.actual += actual;
    if (balanced(record)) {
      totals.recyclable += Math.round(record.recyclableWeight * 100);
      totals.nonRecyclable += Math.round(record.nonRecyclableWeight * 100);
      recyclable += Math.round(record.recyclableWeight * 100);
      nonRecyclable += Math.round(record.nonRecyclableWeight * 100);
      if (record.processingStatus === 'PROCESSED') processed += 1;
    }
    categoryTotals.set(name, totals);
    const collectionDate = record.collectionDate instanceof Date ? record.collectionDate : null;
    if (collectionDate && balanced(record)) {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit' }).formatToParts(collectionDate).map(({ type, value }) => [type, value]));
      const key = `${parts.year}-${parts.month}`;
      months.set(key, (months.get(key) ?? 0) + Math.round(record.recyclableWeight * 100));
    }
  }
  const completedCollections = new Set(records.filter((record) => record.status === 'COMPLETED' && validWeight(record.actualWeight)).map((record) => record.requestNumber)).size;
  return {
    stats: {
      totalCollectedWeight: collected / 100,
      recyclableWeight: recyclable / 100,
      nonRecyclableWeight: nonRecyclable / 100,
      recyclingRate: collected > 0 ? Number((recyclable * 100 / collected).toFixed(1)) : 0,
      completedCollections,
      categoriesProcessed: processed,
    },
    categoryBreakdown: [...categoryTotals.values()].map((item) => ({ category: item.category, actualWeight: item.actual / 100, recyclableWeight: item.recyclable / 100, nonRecyclableWeight: item.nonRecyclable / 100 })).sort((a, b) => b.actualWeight - a.actualWeight),
    monthly: [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-12).map(([month, weight]) => ({ month, recyclableWeight: weight / 100 })),
  };
}

export function adminRecyclingBaseStages() {
  return [
    { $match: { status: { $in: statuses }, 'categories.actualWeight': { $type: 'number', $gte: 0, $lte: maximumWeightKg } } },
    { $unwind: { path: '$categories', includeArrayIndex: 'categoryIndex' } },
    { $match: { 'categories.actualWeight': { $type: 'number', $gte: 0, $lte: maximumWeightKg } } },
    {
      $project: {
        _id: 0,
        requestNumber: 1,
        status: 1,
        customer: 1,
        operator: 1,
        pickup: 1,
        statusHistory: 1,
        createdAt: 1,
        categoryIndex: 1,
        categoryName: '$categories.categoryName',
        estimatedWeight: '$categories.estimatedWeight',
        actualWeight: '$categories.actualWeight',
        recyclableWeight: '$categories.recyclableWeight',
        nonRecyclableWeight: '$categories.nonRecyclableWeight',
        processingStatus: '$categories.processingStatus',
        processingNotes: '$categories.processingNotes',
        collectionDate: {
          $let: {
            vars: {
              events: {
                $filter: {
                  input: { $cond: [{ $isArray: '$statusHistory' }, '$statusHistory', []] },
                  as: 'event',
                  cond: {
                    $and: [
                      { $eq: ['$$event.status', 'COLLECTED'] },
                      { $eq: [{ $type: '$$event.at' }, 'date'] },
                    ],
                  },
                },
              },
            },
            in: { $arrayElemAt: ['$$events.at', -1] },
          },
        },
      },
    },
    { $match: { collectionDate: { $type: 'date' } } },
  ];
}
function safeRecord(record) {
  return {
    requestNumber: record.requestNumber,
    categoryIndex: record.categoryIndex,
    customer: { name: typeof record.customer?.name === 'string' ? record.customer.name : 'Customer', email: typeof record.customer?.email === 'string' ? record.customer.email : '' },
    operator: record.operator ? { name: record.operator.name || '', email: record.operator.email || '' } : null,
    categoryName: typeof record.categoryName === 'string' ? record.categoryName : 'Unspecified category',
    estimatedWeight: validWeight(record.estimatedWeight) ? record.estimatedWeight : null,
    actualWeight: record.actualWeight,
    recyclableWeight: validWeight(record.recyclableWeight) ? record.recyclableWeight : null,
    nonRecyclableWeight: validWeight(record.nonRecyclableWeight) ? record.nonRecyclableWeight : null,
    breakdownBalanced: balanced(record),
    processingStatus: ['PENDING', 'PROCESSED'].includes(record.processingStatus) ? record.processingStatus : 'PENDING',
    processingNotes: typeof record.processingNotes === 'string' ? record.processingNotes.slice(0, 1000) : '',
    collectionDate: record.collectionDate,
    requestStatus: record.status,
    pickup: { serviceAreaName: record.pickup?.serviceAreaName || '', address: record.pickup?.address || '', phone: record.pickup?.phone || '' },
    timeline: (record.statusHistory ?? []).filter((event) => ['COLLECTED', 'AWAITING_PAYMENT', 'PAID', 'COMPLETED'].includes(event?.status) && event?.at instanceof Date).map((event) => ({ status: event.status, at: event.at })),
  };
}

export async function listAdminRecycling(req, res) {
  const parsed = adminRecyclingQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Invalid recycling filters' });
  const query = parsed.data;
  const collection = mongoose.connection.db.collection('collectionRequests');
  const [records, stats] = await Promise.all([
    collection.aggregate([...adminRecyclingBaseStages(),
      ...(query.search ? [{ $match: { $or: [
        { requestNumber: { $regex: RegExp.escape(query.search), $options: 'i' } },
        { 'customer.name': { $regex: RegExp.escape(query.search), $options: 'i' } },
        { 'customer.email': { $regex: RegExp.escape(query.search), $options: 'i' } },
        { 'operator.name': { $regex: RegExp.escape(query.search), $options: 'i' } },
        { 'operator.email': { $regex: RegExp.escape(query.search), $options: 'i' } },
      ] } }] : []),
      ...(query.category !== 'ALL' ? [{ $match: { categoryName: query.category } }] : []),
      ...(query.processingStatus !== 'ALL' ? [{ $match: { processingStatus: query.processingStatus } }] : []),
      ...(query.from || query.to ? [{ $match: { collectionDate: { ...(query.from ? { $gte: new Date(`${query.from}T00:00:00+06:00`) } : {}), ...(query.to ? { $lt: new Date(new Date(`${query.to}T00:00:00+06:00`).getTime() + 86400000) } : {}) } } }] : []),
      { $sort: query.sort === 'date_asc' ? { collectionDate: 1, requestNumber: 1, categoryIndex: 1 } : query.sort === 'weight_asc' ? { actualWeight: 1, requestNumber: 1, categoryIndex: 1 } : query.sort === 'weight_desc' ? { actualWeight: -1, requestNumber: -1, categoryIndex: -1 } : { collectionDate: -1, requestNumber: -1, categoryIndex: -1 } },
      { $facet: { items: [{ $skip: (query.page - 1) * pageSize }, { $limit: pageSize }], total: [{ $count: 'count' }] } },
    ]).toArray(),
    collection.aggregate([...adminRecyclingBaseStages(), { $facet: {
      records: [{ $project: { requestNumber: 1, status: 1, categoryName: 1, actualWeight: 1, recyclableWeight: 1, nonRecyclableWeight: 1, processingStatus: 1, collectionDate: 1 } }],
      categories: [{ $group: { _id: '$categoryName' } }, { $sort: { _id: 1 } }],
    } }]).toArray(),
  ]);
  const all = stats[0]?.records ?? [];
  const summary = summarizeAdminRecycling(all);
  const facet = records[0] ?? { items: [], total: [] };
  return response(res, { stats: summary.stats, categoryBreakdown: summary.categoryBreakdown, monthly: summary.monthly, categories: (stats[0]?.categories ?? []).map((item) => item._id).filter((name) => typeof name === 'string'), records: facet.items.map(safeRecord), total: facet.total[0]?.count ?? 0, page: query.page, pageSize, totalPages: Math.max(1, Math.ceil((facet.total[0]?.count ?? 0) / pageSize)) });
}

export async function getAdminRecyclingRecord(req, res) {
  const params = z.object({ requestNumber: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/), categoryIndex: z.coerce.number().int().min(0).max(99) }).safeParse(req.params);
  if (!params.success) return res.status(400).json({ success: false, message: 'Invalid recycling record ID' });
  const records = await mongoose.connection.db.collection('collectionRequests').aggregate([
    { $match: { requestNumber: params.data.requestNumber, status: { $in: statuses } } },
    { $unwind: { path: '$categories', includeArrayIndex: 'categoryIndex' } },
    { $match: { categoryIndex: params.data.categoryIndex, 'categories.actualWeight': { $type: 'number', $gte: 0, $lte: maximumWeightKg } } },
    ...adminRecyclingBaseStages().slice(3),
    { $limit: 1 },
  ]).toArray();
  if (!records[0]) return res.status(404).json({ success: false, message: 'Collected recycling record not found' });
  return response(res, safeRecord(records[0]));
}
