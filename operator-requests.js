import mongoose from 'mongoose';
import { z } from 'zod';

export const operatorRequestStatuses = [
  'REQUESTED', 'APPROVED', 'SCHEDULED', 'COLLECTED', 'AWAITING_PAYMENT',
  'PAID', 'COMPLETED', 'REJECTED', 'CANCELLED',
];

const pageSize = 10;
const requestNumberSchema = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/);
export const operatorRequestQuerySchema = z.object({
  search: z.string().trim().max(100).default(''),
  status: z.enum(['ALL', ...operatorRequestStatuses]).default('ALL'),
  category: z.string().trim().max(120).default(''),
  pickupDate: z.union([z.literal(''), z.iso.date()]).default(''),
  sort: z.enum(['pickup_asc', 'pickup_desc', 'created_newest', 'created_oldest']).default('pickup_asc'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict();
export const operatorCollectBodySchema = z.object({}).strict();

function privateResponse(res, data) {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data });
}

function invalid(res, message) {
  return res.status(400).json({ success: false, message });
}

function notFound(res) {
  return res.status(404).json({ success: false, message: 'Assigned request not found' });
}

function statusConflict(res) {
  return res.status(409).json({ success: false, message: 'This request can no longer be marked collected. Refresh and check its current status.' });
}

export function operatorAssignedFilter(operatorId, requestNumber) {
  return {
    'operator.id': String(operatorId),
    ...(requestNumber ? { requestNumber } : {}),
  };
}

export function operatorCollectionFilter(operatorId, requestNumber) {
  return { ...operatorAssignedFilter(operatorId, requestNumber), status: 'SCHEDULED' };
}

export function buildOperatorRequestFilter(operatorId, query) {
  const filter = operatorAssignedFilter(operatorId);
  const clauses = [];
  if (query.status !== 'ALL') clauses.push({ status: query.status });
  if (query.category) clauses.push({ 'categories.categoryName': query.category });
  if (query.search) {
    const expression = new RegExp(RegExp.escape(query.search), 'i');
    clauses.push({ $or: [{ requestNumber: expression }, { 'customer.name': expression }, { 'pickup.contactName': expression }] });
  }
  if (query.pickupDate) {
    clauses.push({ $or: [{ 'pickup.scheduledDate': query.pickupDate }, { 'pickup.preferredDate': query.pickupDate }] });
  }
  if (clauses.length) filter.$and = clauses;
  return filter;
}

function requestSummary(request, includeDetail = false) {
  const history = Array.isArray(request.statusHistory) ? request.statusHistory : [];
  const result = {
    id: String(request._id),
    requestNumber: request.requestNumber,
    customer: {
      name: request.customer?.name ?? request.pickup?.contactName ?? 'Customer',
      phone: request.pickup?.phone ?? '',
    },
    categories: (request.categories ?? []).map((category) => ({
      categoryName: category.categoryName ?? 'Waste category',
      estimatedWeight: category.estimatedWeight,
      ...(includeDetail && typeof category.actualWeight === 'number' ? { actualWeight: category.actualWeight } : {}),
    })),
    pickup: {
      address: request.pickup?.address ?? '',
      serviceAreaName: request.pickup?.serviceAreaName ?? '',
      preferredDate: request.pickup?.preferredDate ?? null,
      preferredTime: request.pickup?.preferredTime ?? null,
      scheduledDate: request.pickup?.scheduledDate ?? null,
      scheduledTime: request.pickup?.scheduledTime ?? null,
      ...(includeDetail ? { contactName: request.pickup?.contactName ?? '', instructions: request.pickup?.instructions ?? '' } : {}),
    },
    status: request.status,
    operator: request.operator ? { name: request.operator.name, assignedAt: request.operator.assignedAt ?? null } : null,
    assignedAt: request.operator?.assignedAt ?? null,
    createdAt: request.createdAt,
  };
  if (includeDetail) {
    result.timeline = history
      .filter((event) => operatorRequestStatuses.includes(event?.status) && event?.at instanceof Date && Number.isFinite(event.at.getTime()))
      .map((event) => ({
        status: event.status,
        at: event.at,
        ...(operatorRequestStatuses.includes(event.previousStatus) ? { previousStatus: event.previousStatus } : {}),
      }))
      .sort((a, b) => a.at.getTime() - b.at.getTime());
    result.collectionDate = request.collectionDate ?? null;
  }
  return result;
}

function sortFor(query) {
  if (query.sort === 'created_oldest') return { createdAt: 1, _id: 1 };
  if (query.sort === 'created_newest') return { createdAt: -1, _id: -1 };
  const direction = query.sort === 'pickup_desc' ? -1 : 1;
  return { 'pickup.scheduledAt': direction, 'pickup.preferredAt': direction, createdAt: -1, _id: -1 };
}

export function canOperatorCollect(status) {
  return status === 'SCHEDULED';
}

export async function listOperatorRequests(req, res) {
  const parsed = operatorRequestQuerySchema.safeParse(req.query);
  if (!parsed.success) return invalid(res, 'Invalid request filters');
  if (mongoose.connection.readyState !== 1)
    return res.status(503).json({ success: false, message: 'Database unavailable' });

  const query = parsed.data;
  const requests = mongoose.connection.db.collection('collectionRequests');
  const assigned = operatorAssignedFilter(req.operatorId);
  const filter = buildOperatorRequestFilter(req.operatorId, query);
  const recentAssignmentCutoff = new Date(Date.now() - 7 * 86400000);
  const [total, records, totalAssignedRequests, newAssignedRequests, scheduledPickups, collectedRequests, completedRequests, cancelledRequests, categories] = await Promise.all([
    requests.countDocuments(filter),
    requests.find(filter, { projection: {
      requestNumber: 1, customer: 1, categories: 1, pickup: 1, status: 1,
      operator: 1, createdAt: 1,
    } }).sort(sortFor(query)).skip((query.page - 1) * pageSize).limit(pageSize).toArray(),
    requests.countDocuments(assigned),
    requests.countDocuments({ ...assigned, 'operator.assignedAt': { $gte: recentAssignmentCutoff } }),
    requests.countDocuments({ ...assigned, status: 'SCHEDULED' }),
    requests.countDocuments({ ...assigned, status: 'COLLECTED' }),
    requests.countDocuments({ ...assigned, status: 'COMPLETED' }),
    requests.countDocuments({ ...assigned, status: 'CANCELLED' }),
    requests.distinct('categories.categoryName', assigned),
  ]);
  return privateResponse(res, {
    stats: { totalAssignedRequests, newAssignedRequests, scheduledPickups, collectedRequests, completedRequests, cancelledRequests },
    requests: records.map((request) => requestSummary(request)),
    categories: categories.filter((name) => typeof name === 'string' && name.trim()).sort(),
    total,
    page: query.page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
}

export async function getOperatorRequest(req, res) {
  const parsed = requestNumberSchema.safeParse(req.params.requestNumber);
  if (!parsed.success) return invalid(res, 'Invalid request number');
  if (mongoose.connection.readyState !== 1)
    return res.status(503).json({ success: false, message: 'Database unavailable' });
  const request = await mongoose.connection.db.collection('collectionRequests').findOne(
    operatorAssignedFilter(req.operatorId, parsed.data),
    { projection: {
      requestNumber: 1, 'customer.name': 1, 'categories.categoryName': 1,
      'categories.estimatedWeight': 1, 'categories.actualWeight': 1,
      'pickup.contactName': 1, 'pickup.phone': 1, 'pickup.address': 1,
      'pickup.serviceAreaName': 1, 'pickup.preferredDate': 1, 'pickup.preferredTime': 1,
      'pickup.scheduledDate': 1, 'pickup.scheduledTime': 1, 'pickup.instructions': 1,
      status: 1, 'operator.name': 1, 'operator.assignedAt': 1,
      createdAt: 1, 'statusHistory.status': 1, 'statusHistory.previousStatus': 1, 'statusHistory.at': 1, collectionDate: 1,
    } },
  );
  if (!request) return notFound(res);
  return privateResponse(res, requestSummary(request, true));
}

export async function collectOperatorRequest(req, res) {
  const parsed = requestNumberSchema.safeParse(req.params.requestNumber);
  if (!parsed.success) return invalid(res, 'Invalid request number');
  if (!operatorCollectBodySchema.safeParse(req.body ?? {}).success)
    return invalid(res, 'Collection confirmation does not accept request fields');
  if (mongoose.connection.readyState !== 1)
    return res.status(503).json({ success: false, message: 'Database unavailable' });

  const requestFilter = operatorAssignedFilter(req.operatorId, parsed.data);
  const requests = mongoose.connection.db.collection('collectionRequests');
  const at = new Date();
  const filter = operatorCollectionFilter(req.operatorId, parsed.data);
  const result = await requests.findOneAndUpdate(
    filter,
    {
      $set: { status: 'COLLECTED', collectionDate: at, updatedAt: at },
      $push: { statusHistory: { previousStatus: filter.status, status: 'COLLECTED', at, actorId: req.operatorId } },
    },
    { returnDocument: 'after' },
  );
  if (!result) {
    const current = await requests.findOne(requestFilter, { projection: { status: 1 } });
    return current ? statusConflict(res) : notFound(res);
  }
  return privateResponse(res, requestSummary(result, true));
}
