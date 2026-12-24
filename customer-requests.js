import mongoose from 'mongoose';
import { z } from 'zod';
import { activeStatuses, identifiers } from './customer-dashboard.js';
import { notifyAdministrators, notifyRecipients, requestRecipient } from './notifications.js';

const statuses = [...activeStatuses, 'COMPLETED', 'REJECTED', 'CANCELLED'];
const cancellableStatuses = ['REQUESTED', 'APPROVED', 'SCHEDULED'];
const pageSize = 8;
const querySchema = z
  .object({
    search: z.string().trim().max(80).default(''),
    status: z.enum(['ALL', ...statuses]).default('ALL'),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    sort: z.enum(['newest', 'oldest']).default('newest'),
    page: z.coerce.number().int().min(1).max(10000).default(1),
  })
  .strict()
  .refine(
    (query) => !query.from || !query.to || query.from <= query.to,
    'Start date must be on or before end date'
  );
const requestNumberSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_-]+$/);
const listProjection = {
  isDemo: 1,
  requestNumber: 1,
  status: 1,
  paymentStatus: 1,
  createdAt: 1,
  estimatedFee: 1,
  finalFee: 1,
  'categories.categoryName': 1,
  'categories.estimatedWeight': 1,
  'categories.actualWeight': 1,
  'pickup.address': 1,
  'pickup.serviceAreaName': 1,
  'pickup.preferredDate': 1,
  'pickup.preferredTime': 1,
};
const detailProjection = {
  ...listProjection,
  'categories.unitPrice': 1,
  'categories.notes': 1,
  'categories.image': 1,
  'categories.processingStatus': 1,
  'categories.recyclableWeight': 1,
  'categories.nonRecyclableWeight': 1,
  'pickup.contactName': 1,
  'pickup.scheduledDate': 1,
  'pickup.scheduledTime': 1,
  'pickup.phone': 1,
  'pickup.instructions': 1,
  'operator.name': 1,
  rejectionReason: 1,
  cancelledAt: 1,
  'statusHistory.status': 1,
  'statusHistory.at': 1,
};

function ownerFilter(req) {
  return { ...req.dataScope, customerId: { $in: identifiers(req.customerId) } };
}

function requestFilter(req, res) {
  const parsed = requestNumberSchema.safeParse(req.params.requestNumber);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'Invalid request number' });
    return null;
  }
  return { ...ownerFilter(req), requestNumber: parsed.data };
}

function privateResponse(res, data) {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data });
}

function requestNotFound(res) {
  return res.status(404).json({ success: false, message: 'Request not found' });
}

function dateRange(query) {
  // Date filters use the customer's Bangladesh calendar day, including the whole end day.
  const range = {};
  if (query.from) range.$gte = new Date(`${query.from}T00:00:00+06:00`);
  if (query.to)
    range.$lt = new Date(
      new Date(`${query.to}T00:00:00+06:00`).getTime() + 86400000
    );
  return range;
}

function requestSummary(request) {
  return {
    id: String(request._id),
    isDemo: request.isDemo === true,
    requestNumber: request.requestNumber,
    status: request.status,
    paymentStatus: request.paymentStatus,
    createdAt: request.createdAt,
    estimatedFee: request.estimatedFee,
    finalFee: request.finalFee,
    categories: Array.isArray(request.categories) ? request.categories : [],
    pickup: request.pickup ?? {},
    canCancel: cancellableStatuses.includes(request.status),
  };
}

export async function listCustomerRequests(req, res) {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success)
    return res
      .status(400)
      .json({
        success: false,
        message: 'Invalid request filters or date range',
      });
  const query = parsed.data;
  const owner = ownerFilter(req);
  const filter = { ...owner };
  if (query.status !== 'ALL') filter.status = query.status;
  if (query.search)
    filter.requestNumber = {
      $regex: query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      $options: 'i',
    };
  if (query.from || query.to) filter.createdAt = dateRange(query);
  const direction = query.sort === 'oldest' ? 1 : -1;
  const requests = mongoose.connection.db.collection('collectionRequests');
  const [statusCounts, filteredTotal, records] = await Promise.all([
    requests
      .aggregate([
        { $match: owner },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ])
      .toArray(),
    requests.countDocuments(filter),
    requests
      .find(filter, { projection: listProjection })
      .sort({ createdAt: direction, _id: direction })
      .skip((query.page - 1) * pageSize)
      .limit(pageSize)
      .toArray(),
  ]);
  const counts = { total: 0, pending: 0, completed: 0, cancelledOrRejected: 0 };
  for (const { _id: status, count } of statusCounts) {
    counts.total += count;
    if (activeStatuses.includes(status)) counts.pending += count;
    if (status === 'COMPLETED') counts.completed += count;
    if (status === 'CANCELLED' || status === 'REJECTED')
      counts.cancelledOrRejected += count;
  }
  return privateResponse(res, {
    counts,
    requests: records.map(requestSummary),
    filteredTotal,
    page: query.page,
    pageSize,
  });
}

function requestTimeline(request) {
  const events = [{ status: 'REQUESTED', at: request.createdAt }];
  for (const event of Array.isArray(request.statusHistory)
    ? request.statusHistory
    : []) {
    if (
      !event ||
      !statuses.includes(event.status) ||
      event.status === 'REQUESTED' ||
      !(event.at instanceof Date)
    )
      continue;
    events.push({ status: event.status, at: event.at });
  }
  if (
    request.status === 'CANCELLED' &&
    !events.some((event) => event.status === 'CANCELLED') &&
    request.cancelledAt
  ) {
    events.push({ status: 'CANCELLED', at: request.cancelledAt });
  }
  events.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  if (events.at(-1)?.status !== request.status)
    events.push({ status: request.status });
  return events;
}

export async function getCustomerRequest(req, res) {
  const filter = requestFilter(req, res);
  if (!filter) return;
  const db = mongoose.connection.db;
  const request = await db
    .collection('collectionRequests')
    .findOne(filter, { projection: detailProjection });
  if (!request) return requestNotFound(res);
  const payments = await db
    .collection('payments')
    .find(
      { ...ownerFilter(req), requestNumber: request.requestNumber },
      {
        projection: {
          _id: 1,
          isDemo: 1,
          transactionId: 1,
          paymentReference: 1,
          status: 1,
          amount: 1,
          amountMinor: 1,
          currency: 1,
          provider: 1,
          paymentMethod: 1,
          stripeCheckoutSessionId: 1,
          stripePaymentIntentId: 1,
          attemptNumber: 1,
          createdAt: 1,
          verifiedAt: 1,
          expiresAt: 1,
          failureReason: 1,
        },
      }
    )
    .sort({ createdAt: -1, _id: -1 })
    .limit(5)
    .toArray();
  return privateResponse(res, {
    ...requestSummary(request),
    operatorName:
      typeof request.operator?.name === 'string'
        ? request.operator.name
        : undefined,
    rejectionReason:
      request.status === 'REJECTED' &&
      typeof request.rejectionReason === 'string'
        ? request.rejectionReason
        : undefined,
    timeline: requestTimeline(request),
    payments: payments.map((payment) => ({ ...payment, id: String(payment._id), _id: undefined })),
  });
}

export async function cancelCustomerRequest(req, res) {
  const filter = requestFilter(req, res);
  if (!filter) return;
  if (
    !z
      .object({})
      .strict()
      .safeParse(req.body ?? {}).success
  )
    return res
      .status(400)
      .json({
        success: false,
        message: 'Cancellation does not accept request fields',
      });
  const requests = mongoose.connection.db.collection('collectionRequests');
  const now = new Date();
  // Ownership and current status must both match in the atomic write. A
  // concurrent collection/status update cannot be overwritten by cancellation.
  const updated = await requests.findOneAndUpdate(
    { ...filter, status: { $in: cancellableStatuses } },
    {
      $set: { status: 'CANCELLED', cancelledAt: now, updatedAt: now },
      $push: { statusHistory: { status: 'CANCELLED', at: now } },
    },
    {
      returnDocument: 'after',
      projection: { isDemo: 1, requestNumber: 1, status: 1, cancelledAt: 1, 'operator.id': 1 },
    }
  );
  if (updated) {
    const request = { ...updated, customerId: req.customerId };
    const event = {
      request,
      isDemo: updated.isDemo,
      createdAt: updated.cancelledAt,
      eventKey: `pickup-cancelled:${String(updated._id)}:${updated.cancelledAt?.getTime()}`,
    };
    await Promise.all([
      notifyRecipients(mongoose.connection.db, [requestRecipient(request, 'customer')], {
        ...event,
        type: 'PICKUP_CANCELLED',
        title: 'Pickup request cancelled',
        message: `Pickup ${updated.requestNumber} was cancelled.`,
      }),
      notifyRecipients(mongoose.connection.db, [requestRecipient(request, 'operator')], {
        ...event,
        type: 'PICKUP_CANCELLED',
        title: 'Pickup assignment cancelled',
        message: `Pickup ${updated.requestNumber} was cancelled by the customer.`,
      }),
      notifyAdministrators(mongoose.connection.db, {
        ...event,
        type: 'OPERATIONAL_ATTENTION',
        title: 'Pickup request cancelled',
        message: `Pickup ${updated.requestNumber} was cancelled by the customer.`,
      }),
    ]);
    return privateResponse(res, {
      requestNumber: updated.requestNumber,
      status: updated.status,
      cancelledAt: updated.cancelledAt,
    });
  }
  const existing = await requests.findOne(filter, {
    projection: { isDemo: 1, requestNumber: 1, status: 1, cancelledAt: 1 },
  });
  if (!existing) return requestNotFound(res);
  if (existing.status === 'CANCELLED')
    return privateResponse(res, {
      requestNumber: existing.requestNumber,
      status: existing.status,
      cancelledAt: existing.cancelledAt,
    });
  return res
    .status(409)
    .json({
      success: false,
      message:
        'This request can no longer be cancelled. Only requested, approved or scheduled pickups can be cancelled.',
    });
}
