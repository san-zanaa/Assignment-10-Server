import mongoose from 'mongoose';
import { requestTimeline } from './request-history.js';
import { z } from 'zod';
import { calculateFee, maxCategories, maxWeight, maxPrice, twoDecimals } from './pickup-requests.js';
import { toHundredths, validWeight, balanced } from './recycling-rules.js';
import { notifyAdministrators, notifyRecipients, requestRecipient } from './notifications.js';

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
const actualWeightSchema = z.number().min(0.01).max(maxWeight).refine(twoDecimals, 'Use up to two decimal places');
export const operatorWeightBodySchema = z.object({
  weights: z.array(z.object({
    categoryIndex: z.number().int().min(0).max(maxCategories - 1),
    actualWeight: actualWeightSchema,
  }).strict()).min(1).max(maxCategories).refine(
    (weights) => new Set(weights.map((line) => line.categoryIndex)).size === weights.length,
    'Each category must be recorded exactly once',
  ),
}).strict();

const recyclingWeightSchema = z.number().refine(validWeight, 'Use a non-negative weight with up to two decimal places');
export const operatorRecyclingBodySchema = z.object({
  categoryIndex: z.number().int().min(0).max(maxCategories - 1),
  recyclableWeight: recyclingWeightSchema,
  nonRecyclableWeight: recyclingWeightSchema,
}).strict();

function canRecordRecycling(request) {
  return request.status === 'PAID' && request.paymentStatus === 'PAID' &&
    Array.isArray(request.categories) && request.categories.length > 0 && request.categories.length <= maxCategories;
}

function canRecordWeights(request) {
  return request.status === 'COLLECTED' && request.paymentStatus === 'UNPAID' &&
    Array.isArray(request.categories) && request.categories.length > 0 && request.categories.length <= maxCategories;
}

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
    isDemo: request.isDemo === true,
    requestNumber: request.requestNumber,
    customer: {
      name: request.customer?.name ?? request.pickup?.contactName ?? 'Customer',
      phone: request.pickup?.phone ?? '',
    },
    categories: (request.categories ?? []).map((category) => ({
      categoryName: category.categoryName ?? 'Waste category',
      estimatedWeight: category.estimatedWeight,
      ...(typeof category.actualWeight === 'number' ? { actualWeight: category.actualWeight } : {}),
      recyclableWeight: category.recyclableWeight,
      nonRecyclableWeight: category.nonRecyclableWeight,
      processingStatus: category.processingStatus,
      ...(includeDetail ? { processedAt: category.processedAt, notes: category.notes, image: category.image } : {}),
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
    result.timeline = requestTimeline(request, operatorRequestStatuses);
    result.collectionDate = request.collectionDate instanceof Date && Number.isFinite(request.collectionDate.getTime())
      ? request.collectionDate
      : history.findLast((event) => event?.status === 'COLLECTED' && event.at instanceof Date && Number.isFinite(event.at.getTime()))?.at ?? null;
    result.weightRecording = { allowed: canRecordWeights(request), maxWeight };
    result.recyclingRecording = { allowed: canRecordRecycling(request) };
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
  const assigned = { ...req.dataScope, ...operatorAssignedFilter(req.operatorId) };
  const filter = { ...req.dataScope, ...buildOperatorRequestFilter(req.operatorId, query) };
  const recentAssignmentCutoff = new Date(Date.now() - 7 * 86400000);
  const [total, records, totalAssignedRequests, newAssignedRequests, scheduledPickups, collectedRequests, completedRequests, cancelledRequests, categories] = await Promise.all([
    requests.countDocuments(filter),
    requests.find(filter, { projection: {
      isDemo: 1, requestNumber: 1, customer: 1, categories: 1, pickup: 1, status: 1,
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
    { ...req.dataScope, ...operatorAssignedFilter(req.operatorId, parsed.data) },
    { projection: {
      isDemo: 1, requestNumber: 1, 'customer.name': 1, 'categories.categoryName': 1,
      'categories.estimatedWeight': 1, 'categories.actualWeight': 1,
      'categories.recyclableWeight': 1, 'categories.nonRecyclableWeight': 1,
      'categories.processingStatus': 1, 'categories.processedAt': 1,
      'categories.notes': 1, 'categories.image': 1,
      'pickup.contactName': 1, 'pickup.phone': 1, 'pickup.address': 1,
      'pickup.serviceAreaName': 1, 'pickup.preferredDate': 1, 'pickup.preferredTime': 1,
      'pickup.scheduledDate': 1, 'pickup.scheduledTime': 1, 'pickup.instructions': 1,
      paymentStatus: 1,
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

  const requestFilter = { ...req.dataScope, ...operatorAssignedFilter(req.operatorId, parsed.data) };
  const requests = mongoose.connection.db.collection('collectionRequests');
  const at = new Date();
  const filter = { ...requestFilter, status: 'SCHEDULED' };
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
  const event = {
    request: result,
    isDemo: result.isDemo,
    createdAt: result.collectionDate,
    eventKey: `collection-completed:${String(result._id)}:${result.collectionDate?.getTime()}`,
  };
  await Promise.all([
    notifyRecipients(mongoose.connection.db, [requestRecipient(result, 'customer')], {
      ...event,
      type: 'COLLECTION_COMPLETED',
      title: 'Pickup collected',
      message: `Pickup ${result.requestNumber} has been collected. Final weights are being recorded.`,
    }),
    notifyAdministrators(mongoose.connection.db, {
      ...event,
      type: 'COLLECTION_COMPLETED',
      title: 'Pickup collected',
      message: `Pickup ${result.requestNumber} was collected by its assigned operator.`,
    }),
  ]);
  return privateResponse(res, requestSummary(result, true));
}

// Finalize all category weights against the immutable request snapshots.
export async function recordOperatorWeights(req, res) {
  const number = requestNumberSchema.safeParse(req.params.requestNumber);
  if (!number.success) return invalid(res, 'Invalid request number');
  const parsed = operatorWeightBodySchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, 'Enter one positive weight per category, up to 10,000 kg with two decimal places');
  if (mongoose.connection.readyState !== 1)
    return res.status(503).json({ success: false, message: 'Database unavailable' });

  const requests = mongoose.connection.db.collection('collectionRequests');
  const assigned = { ...req.dataScope, ...operatorAssignedFilter(req.operatorId, number.data) };
  const current = await requests.findOne(assigned);
  if (!current) return notFound(res);
  const conflict = () => res.status(409).json({ success: false, message: 'Actual weights can only be finalized for an unpaid, collected request. Refresh to check its current details.' });
  if (!canRecordWeights(current)) return conflict();

  const weights = new Map(parsed.data.weights.map((line) => [line.categoryIndex, line.actualWeight]));
  if (weights.size !== current.categories.length || current.categories.some((_, index) => !weights.has(index)))
    return invalid(res, 'Enter actual weight for every requested category');

  const updates = {};
  for (const [index, category] of current.categories.entries()) {
    const actualWeight = weights.get(index);
    if (category.actualWeight != null && category.actualWeight !== actualWeight)
      return res.status(409).json({ success: false, message: 'Previously recorded weights cannot be changed' });
    const price = category.unitPrice;
    if (typeof price !== 'number' || !Number.isFinite(price) || price < 0 || price > maxPrice || !twoDecimals(price))
      return res.status(409).json({ success: false, message: 'A saved category price is unavailable. Contact an Administrator.' });
    if (category.actualWeight == null) updates[`categories.${index}.actualWeight`] = actualWeight;
  }
  const finalFee = calculateFee(current.categories.map((line, index) => ({
    unitPrice: line.unitPrice, actualWeight: weights.get(index),
  })), 'actualWeight');
  if (current.finalFee != null && current.finalFee !== finalFee)
    return res.status(409).json({ success: false, message: 'The saved final fee conflicts with the recorded weights. Contact an Administrator.' });

  const at = new Date();
  // Match the snapshots used in the calculation as well as owner and status.
  // A concurrent submission or change to any category makes this update fail.
  const updated = await requests.findOneAndUpdate(
    { ...assigned, status: 'COLLECTED', paymentStatus: 'UNPAID', categories: current.categories,
      finalFee: current.finalFee ?? null },
    {
      $set: { ...updates, finalFee, status: 'AWAITING_PAYMENT', updatedAt: at },
      $push: { statusHistory: { previousStatus: 'COLLECTED', status: 'AWAITING_PAYMENT', at, actorId: req.operatorId } },
    },
    { returnDocument: 'after' },
  );
  if (!updated) {
    return await requests.findOne(assigned, { projection: { _id: 1 } }) ? conflict() : notFound(res);
  }
  return privateResponse(res, requestSummary(updated, true));
}

// Process one category per submission. The final balanced category completes the request.
export async function recordOperatorRecycling(req, res) {
  const number = requestNumberSchema.safeParse(req.params.requestNumber);
  if (!number.success) return invalid(res, 'Invalid request number');
  const parsed = operatorRecyclingBodySchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, 'Enter non-negative numeric recycling weights with up to two decimal places');
  if (mongoose.connection.readyState !== 1)
    return res.status(503).json({ success: false, message: 'Database unavailable' });

  const requests = mongoose.connection.db.collection('collectionRequests');
  const assigned = { ...req.dataScope, ...operatorAssignedFilter(req.operatorId, number.data) };
  const current = await requests.findOne(assigned);
  if (!current) return notFound(res);
  const conflict = (message) => res.status(409).json({ success: false, message });
  if (!canRecordRecycling(current))
    return conflict('Recycling can only be recorded for a paid request awaiting processing.');

  const { categoryIndex, recyclableWeight, nonRecyclableWeight } = parsed.data;
  const category = current.categories[categoryIndex];
  if (!category) return invalid(res, 'Invalid waste category');
  if (category.processingStatus === 'PROCESSED') return conflict('This category has already been processed.');
  if (category.processingStatus != null && category.processingStatus !== 'PENDING')
    return conflict('This category has an invalid processing status. Contact an Administrator.');
  const actual = toHundredths(category.actualWeight);
  if (actual === null) return conflict('A valid actual collected weight is required before recycling.');
  const recyclable = toHundredths(recyclableWeight);
  const nonRecyclable = toHundredths(nonRecyclableWeight);
  if (recyclable + nonRecyclable !== actual)
    return invalid(res, 'Recyclable and non-recyclable weights must add up to the actual collected weight.');
  if ((category.recyclableWeight != null && toHundredths(category.recyclableWeight) !== recyclable) ||
      (category.nonRecyclableWeight != null && toHundredths(category.nonRecyclableWeight) !== nonRecyclable))
    return conflict('Previously recorded recycling weights cannot be changed.');

  const processed = { ...category, recyclableWeight: recyclable / 100, nonRecyclableWeight: nonRecyclable / 100, processingStatus: 'PROCESSED' };
  const complete = current.categories.every((line, index) => {
    const candidate = index === categoryIndex ? processed : line;
    return candidate?.processingStatus === 'PROCESSED' && balanced(candidate);
  });
  const at = new Date();
  const prefix = `categories.${categoryIndex}`;
  const updated = await requests.findOneAndUpdate(
    { ...assigned, status: 'PAID', paymentStatus: 'PAID', categories: current.categories },
    {
      $set: {
        [`${prefix}.recyclableWeight`]: processed.recyclableWeight,
        [`${prefix}.nonRecyclableWeight`]: processed.nonRecyclableWeight,
        [`${prefix}.processingStatus`]: 'PROCESSED',
        [`${prefix}.processedAt`]: at,
        [`${prefix}.processedBy`]: req.operatorId,
        updatedAt: at,
        ...(complete ? { status: 'COMPLETED' } : {}),
      },
      ...(complete ? { $push: { statusHistory: { previousStatus: 'PAID', status: 'COMPLETED', at, actorId: req.operatorId } } } : {}),
    },
    { returnDocument: 'after' },
  );
  if (!updated) {
    return await requests.findOne(assigned, { projection: { _id: 1 } })
      ? conflict('The recycling record has changed. Refresh and try again.') : notFound(res);
  }
  if (complete) {
    const event = {
      request: updated,
      isDemo: updated.isDemo,
      createdAt: at,
      eventKey: `recycling-complete:${String(updated._id)}:${at.getTime()}`,
    };
    await Promise.all([
      notifyRecipients(mongoose.connection.db, [requestRecipient(updated, 'customer')], {
        ...event,
        type: 'RECYCLING_AVAILABLE',
        title: 'Recycling information available',
        message: `Recycling results for pickup ${updated.requestNumber} are ready to view.`,
      }),
      notifyAdministrators(mongoose.connection.db, {
        ...event,
        type: 'RECYCLING_AVAILABLE',
        title: 'Recycling processing completed',
        message: `All categories for pickup ${updated.requestNumber} have been processed.`,
      }),
    ]);
  }
  return privateResponse(res, requestSummary(updated, true));
}
