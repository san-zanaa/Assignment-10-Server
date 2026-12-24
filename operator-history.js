import mongoose from 'mongoose';
import { z } from 'zod';
import { operatorAssignedFilter, buildOperatorRequestFilter } from './operator-requests.js';

export const collectionHistoryStatuses = ['COLLECTED', 'AWAITING_PAYMENT', 'PAID', 'COMPLETED'];
const pageSize = 10;
const dateSchema = z.union([z.literal(''), z.iso.date()]);
export const operatorHistoryQuerySchema = z.object({
  search: z.string().trim().max(100).default(''),
  category: z.string().trim().max(120).default(''),
  status: z.enum(['ALL', ...collectionHistoryStatuses]).default('ALL'),
  from: dateSchema.default(''),
  to: dateSchema.default(''),
  sort: z.enum(['newest', 'oldest']).default('newest'),
  page: z.string().regex(/^[1-9]\d{0,4}$/).transform(Number).pipe(z.number().int().min(1).max(10000)).default(1),
}).strict().refine((query) => !query.from || !query.to || query.from <= query.to, 'Invalid collection date range');

function dateStart(value) { return new Date(`${value}T00:00:00+06:00`); }

export function buildHistoryPipeline(operatorId, query, scope) {
  const owned = { ...scope, ...operatorAssignedFilter(operatorId), status: { $in: collectionHistoryStatuses } };
  // Reuse the assigned-request search and category matching without its preferred/scheduled date filter.
  const { 'operator.id': _owner, ...search } = buildOperatorRequestFilter(operatorId, { ...query, status: 'ALL', pickupDate: '' });
  const collectionDate = {};
  if (query.from) collectionDate.$gte = dateStart(query.from);
  if (query.to) collectionDate.$lt = new Date(dateStart(query.to).getTime() + 86400000);
  const match = {
    ...search,
    ...(query.status !== 'ALL' ? { status: query.status } : {}),
    ...(query.from || query.to ? { collectionDate } : {}),
  };
  const direction = query.sort === 'oldest' ? 1 : -1;
  return [
    { $match: owned },
    { $project: {
      isDemo: 1, requestNumber: 1, status: 1, 'customer.name': 1, 'pickup.contactName': 1,
      'pickup.address': 1, 'pickup.serviceAreaName': 1, 'pickup.scheduledDate': 1, 'pickup.scheduledTime': 1,
      'categories.categoryName': 1, 'categories.estimatedWeight': 1, 'categories.actualWeight': 1,
      'categories.recyclableWeight': 1, 'categories.nonRecyclableWeight': 1, 'categories.processingStatus': 1,
      collectionDate: { $cond: [
        { $eq: [{ $type: '$collectionDate' }, 'date'] }, '$collectionDate',
        { $let: {
          vars: { events: { $filter: {
            input: { $cond: [{ $isArray: '$statusHistory' }, '$statusHistory', []] },
            as: 'event', cond: { $and: [{ $eq: ['$$event.status', 'COLLECTED'] }, { $eq: [{ $type: '$$event.at' }, 'date'] }] },
          } } },
          in: { $ifNull: [{ $arrayElemAt: ['$$events.at', -1] }, null] },
        } },
      ] },
    } },
    { $facet: {
      records: [
        { $match: match },
        { $set: { missingCollectionDate: { $cond: [{ $eq: ['$collectionDate', null] }, 1, 0] } } },
        { $sort: { missingCollectionDate: 1, collectionDate: direction, _id: direction } },
        { $skip: (query.page - 1) * pageSize }, { $limit: pageSize },
      ],
      total: [{ $match: match }, { $count: 'count' }],
      categories: [{ $unwind: '$categories' }, { $group: { _id: '$categories.categoryName' } }, { $sort: { _id: 1 } }],
    } },
  ];
}

function historySummary(record) {
  return {
    isDemo: record.isDemo === true,
    requestNumber: record.requestNumber,
    customerName: record.customer?.name || record.pickup?.contactName || 'Customer',
    pickupAddress: record.pickup?.address ?? '',
    serviceAreaName: record.pickup?.serviceAreaName ?? '',
    scheduledDate: record.pickup?.scheduledDate ?? null,
    scheduledTime: record.pickup?.scheduledTime ?? null,
    collectionDate: record.collectionDate ?? null,
    status: record.status,
    categories: (record.categories ?? []).map((category) => ({
      categoryName: category.categoryName ?? 'Waste category',
      estimatedWeight: category.estimatedWeight,
      actualWeight: category.actualWeight,
      recyclableWeight: category.recyclableWeight,
      nonRecyclableWeight: category.nonRecyclableWeight,
      processingStatus: category.processingStatus,
    })),
  };
}

export async function listOperatorHistory(req, res) {
  const parsed = operatorHistoryQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Invalid collection history filters or date range' });
  if (mongoose.connection.readyState !== 1) return res.status(503).json({ success: false, message: 'Database unavailable' });
  const query = parsed.data;
  const [result] = await mongoose.connection.db.collection('collectionRequests').aggregate(buildHistoryPipeline(req.operatorId, query, req.dataScope)).toArray();
  const total = result?.total?.[0]?.count ?? 0;
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data: {
    records: (result?.records ?? []).map(historySummary),
    categories: (result?.categories ?? []).map((item) => item._id).filter((name) => typeof name === 'string' && name.trim()),
    total, page: query.page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)),
  } });
}
