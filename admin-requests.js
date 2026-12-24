import mongoose from 'mongoose';
import { requestTimeline } from './request-history.js';
import { z } from 'zod';
import { optionalDateQuery } from './admin-query.js';
import { identifiers } from './customer-dashboard.js';
import { notifyRecipients, requestRecipient } from './notifications.js';

export const requestStatuses = [
  'REQUESTED',
  'APPROVED',
  'SCHEDULED',
  'COLLECTED',
  'AWAITING_PAYMENT',
  'PAID',
  'COMPLETED',
  'REJECTED',
  'CANCELLED',
];

const pageSize = 10;
const requestNumberSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_-]+$/);
export const adminRequestQuerySchema = z
  .object({
    search: z.string().trim().max(100).default(''),
    status: z.enum(['ALL', ...requestStatuses]).default('ALL'),
    category: z.string().trim().max(120).default(''),
    serviceArea: z.string().trim().max(120).default(''),
    from: optionalDateQuery,
    to: optionalDateQuery,
    sort: z.enum(['newest', 'oldest']).default('newest'),
    page: z.coerce.number().int().min(1).max(10000).default(1),
  })
  .strict()
  .refine(
    (query) => !query.from || !query.to || query.from <= query.to,
    'Start date must be on or before end date'
  );

export const rejectAdminRequestSchema = z
  .object({ reason: z.string().trim().min(10).max(500) })
  .strict();
export const assignAdminRequestSchema = z
  .object({
    operatorId: z.string().trim().min(1).max(100),
    scheduledDate: z.iso.date(),
    scheduledTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  })
  .strict();
export const scheduleAdminRequestSchema = z
  .object({
    scheduledDate: z.iso.date(),
    scheduledTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  })
  .strict();

function privateResponse(res, data) {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data });
}

function requestNumber(req, res) {
  const result = requestNumberSchema.safeParse(req.params.requestNumber);
  if (!result.success) {
    res.status(400).json({ success: false, message: 'Invalid request number' });
    return null;
  }
  return result.data;
}

function dateRange(query) {
  const range = {};
  if (query.from) range.$gte = new Date(`${query.from}T00:00:00+06:00`);
  if (query.to)
    range.$lt = new Date(
      new Date(`${query.to}T00:00:00+06:00`).getTime() + 86400000
    );
  return range;
}

function scheduledDateTime(date, time) {
  const value = new Date(`${date}T${time}:00+06:00`);
  return Number.isFinite(value.getTime()) && value.getTime() > Date.now()
    ? value
    : null;
}

export function canAdminTransition(status, action) {
  if (action === 'approve' || action === 'reject') return status === 'REQUESTED';
  if (action === 'assign') return status === 'APPROVED' || status === 'SCHEDULED';
  if (action === 'schedule') return status === 'SCHEDULED';
  return false;
}

function statusConflict(res) {
  return res.status(409).json({
    success: false,
    message: 'This request changed or can no longer use that action. Refresh the page.',
  });
}

function notFound(res) {
  return res.status(404).json({ success: false, message: 'Request not found' });
}

function validationError(res, message) {
  return res.status(400).json({ success: false, message });
}

function audit(status, adminId, at) {
  return { status, at, actorId: adminId };
}

function requestSummary(request) {
  return {
    id: String(request._id),
    isDemo: request.isDemo === true,
    requestNumber: request.requestNumber,
    customer: {
      name: request.customer?.name ?? request.pickup?.contactName ?? 'Customer',
      email: request.customer?.email,
    },
    categories: (request.categories ?? []).map((category) => ({
      categoryName: category.categoryName,
      estimatedWeight: category.estimatedWeight,
      actualWeight: category.actualWeight,
    })),
    pickup: {
      contactName: request.pickup?.contactName,
      phone: request.pickup?.phone,
      address: request.pickup?.address,
      serviceAreaName: request.pickup?.serviceAreaName,
      preferredDate: request.pickup?.preferredDate,
      preferredTime: request.pickup?.preferredTime,
      scheduledDate: request.pickup?.scheduledDate,
      scheduledTime: request.pickup?.scheduledTime,
    },
    status: request.status,
    paymentStatus: request.paymentStatus,
    operator: request.operator
      ? {
          id: request.operator.id,
          name: request.operator.name,
          email: request.operator.email,
        }
      : null,
    estimatedFee: request.estimatedFee,
    finalFee: request.finalFee,
    createdAt: request.createdAt,
  };
}

export async function listAdminRequests(req, res) {
  const parsed = adminRequestQuerySchema.safeParse(req.query);
  if (!parsed.success)
    return validationError(res, 'Invalid request filters or date range');

  const query = parsed.data;
  const filter = { ...req.dataScope };
  if (query.status !== 'ALL') filter.status = query.status;
  if (query.category) filter['categories.categoryName'] = query.category;
  if (query.serviceArea) filter['pickup.serviceAreaName'] = query.serviceArea;
  if (query.from || query.to) filter.createdAt = dateRange(query);
  if (query.search) {
    const expression = new RegExp(RegExp.escape(query.search), 'i');
    filter.$or = [
      { requestNumber: expression },
      { 'customer.name': expression },
      { 'customer.email': expression },
      { 'pickup.contactName': expression },
    ];
  }

  const requests = mongoose.connection.db.collection('collectionRequests');
  const [statusGroups, total, records] = await Promise.all([
    requests.aggregate([{ $match: req.dataScope }, { $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
    requests.countDocuments(filter),
    requests
      .find(filter, {
        projection: {
          isDemo: 1,
          requestNumber: 1,
          customer: 1,
          categories: 1,
          pickup: 1,
          status: 1,
          paymentStatus: 1,
          operator: 1,
          estimatedFee: 1,
          finalFee: 1,
          createdAt: 1,
        },
      })
      .sort({ createdAt: query.sort === 'oldest' ? 1 : -1, _id: query.sort === 'oldest' ? 1 : -1 })
      .skip((query.page - 1) * pageSize)
      .limit(pageSize)
      .toArray(),
  ]);

  const counts = Object.fromEntries(requestStatuses.map((status) => [status, 0]));
  let allRequests = 0;
  for (const group of statusGroups) {
    allRequests += group.count;
    if (Object.hasOwn(counts, group._id)) counts[group._id] = group.count;
  }
  const categoryNames = await requests.distinct('categories.categoryName', req.dataScope);
  const serviceAreas = await requests.distinct('pickup.serviceAreaName', req.dataScope);
  res.set('Cache-Control', 'private, no-store');
  return res.json({
    success: true,
    data: {
      stats: {
        totalRequests: allRequests,
        newRequests: counts.REQUESTED,
        approvedRequests: counts.APPROVED,
        scheduledRequests: counts.SCHEDULED,
        collectedRequests: counts.COLLECTED,
        completedRequests: counts.COMPLETED,
        rejectedRequests: counts.REJECTED,
      },
      requests: records.map(requestSummary),
      filters: {
        categories: categoryNames.filter((name) => typeof name === 'string' && name.trim()).sort(),
        serviceAreas: serviceAreas.filter((name) => typeof name === 'string' && name.trim()).sort(),
      },
      total,
      page: query.page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  });
}

export async function getAdminRequest(req, res) {
  const number = requestNumber(req, res);
  if (!number) return;
  const request = await mongoose.connection.db
    .collection('collectionRequests')
    .findOne(
      { ...req.dataScope, requestNumber: number },
      {
        projection: {
          isDemo: 1,
          requestNumber: 1,
          customer: 1,
          categories: 1,
          pickup: 1,
          status: 1,
          paymentStatus: 1,
          operator: 1,
          estimatedFee: 1,
          finalFee: 1,
          createdAt: 1,
          statusHistory: 1,
          rejectionReason: 1,
        },
      }
    );
  if (!request) return notFound(res);
  return privateResponse(res, {
    ...requestSummary(request),
    categories: (request.categories ?? []).map((category) => ({
      categoryName: category.categoryName,
      estimatedWeight: category.estimatedWeight,
      actualWeight: category.actualWeight,
      unitPrice: category.unitPrice,
      notes: category.notes,
      image: category.image,
      recyclableWeight: category.recyclableWeight,
      nonRecyclableWeight: category.nonRecyclableWeight,
      processingStatus: category.processingStatus,
    })),
    pickup: {
      ...requestSummary(request).pickup,
      instructions: request.pickup?.instructions,
      preferredAt: request.pickup?.preferredAt,
      scheduledAt: request.pickup?.scheduledAt,
    },
    timeline: requestTimeline(request, requestStatuses).map(({ status, at }) => ({ status, at })),
    rejectionReason: request.status === 'REJECTED' ? request.rejectionReason : undefined,
  });
}

export async function getAdminRequestOptions(req, res) {
  const db = mongoose.connection.db;
  const operators = await db
      .collection('user')
      .find(
        { ...req.dataScope, role: 'operator', active: { $ne: false }, banned: { $ne: true } },
        { projection: { name: 1, email: 1, active: 1 } }
      )
      .sort({ name: 1, _id: 1 })
      .limit(200)
      .toArray();
  return privateResponse(res, {
    operators: operators
      .filter((operator) => typeof operator.name === 'string' && operator.name.trim())
      .map((operator) => ({
        id: String(operator._id),
        name: operator.name.trim(),
        email: operator.email,
      })),
  });
}

async function transitionRequest(req, res, allowedStatuses, update) {
  const number = requestNumber(req, res);
  if (!number) return;
  const current = await mongoose.connection.db
    .collection('collectionRequests')
    .findOne({ ...req.dataScope, requestNumber: number }, { projection: { status: 1 } });
  if (!current) return notFound(res);
  if (!allowedStatuses.includes(current.status)) return statusConflict(res);
  const result = await mongoose.connection.db
    .collection('collectionRequests')
    .findOneAndUpdate(
      { ...req.dataScope, requestNumber: number, status: { $in: allowedStatuses } },
      update,
      { returnDocument: 'after' }
    );
  if (!result) return statusConflict(res);
  const status = update.$set?.status;
  const notification = status === 'APPROVED'
    ? { type: 'REQUEST_APPROVED', title: 'Pickup request approved', message: `Your pickup request ${result.requestNumber} was approved.` }
    : status === 'REJECTED'
      ? { type: 'REQUEST_REJECTED', title: 'Pickup request rejected', message: `Your pickup request ${result.requestNumber} was rejected: ${result.rejectionReason}` }
      : null;
  if (notification) await notifyRecipients(mongoose.connection.db, [requestRecipient(result, 'customer')], {
    ...notification,
    request: result,
    isDemo: result.isDemo,
    createdAt: result.updatedAt,
    eventKey: `request-${status.toLowerCase()}:${String(result._id)}:${result.updatedAt?.getTime()}`,
  });
  return privateResponse(res, requestSummary(result));
}

export async function approveAdminRequest(req, res) {
  if (!z.object({}).strict().safeParse(req.body ?? {}).success)
    return validationError(res, 'Approval does not accept request fields');
  const at = new Date();
  return transitionRequest(req, res, ['REQUESTED'], {
    $set: { status: 'APPROVED', updatedAt: at },
    $push: { statusHistory: audit('APPROVED', req.adminId, at) },
  });
}

export async function rejectAdminRequest(req, res) {
  const parsed = rejectAdminRequestSchema.safeParse(req.body);
  if (!parsed.success)
    return validationError(res, 'Enter a rejection reason between 10 and 500 characters');
  const at = new Date();
  return transitionRequest(req, res, ['REQUESTED'], {
    $set: {
      status: 'REJECTED',
      rejectionReason: parsed.data.reason,
      rejectedAt: at,
      updatedAt: at,
    },
    $push: { statusHistory: audit('REJECTED', req.adminId, at) },
  });
}

function parseSchedule(res, body, schema) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    validationError(res, 'Choose a valid future pickup date and time');
    return null;
  }
  const scheduledAt = scheduledDateTime(
    parsed.data.scheduledDate,
    parsed.data.scheduledTime
  );
  if (!scheduledAt) {
    validationError(res, 'Choose a future pickup date and time');
    return null;
  }
  return { ...parsed.data, scheduledAt };
}

export async function assignAdminRequest(req, res) {
  const number = requestNumber(req, res);
  if (!number) return;
  const parsed = assignAdminRequestSchema.safeParse(req.body);
  if (!parsed.success)
    return validationError(res, 'Choose an eligible operator and valid future pickup date and time');
  const scheduledAt = scheduledDateTime(
    parsed.data.scheduledDate,
    parsed.data.scheduledTime
  );
  if (!scheduledAt)
    return validationError(res, 'Choose a future pickup date and time');

  const db = mongoose.connection.db;
  const operator = await db.collection('user').findOne(
    {
      _id: { $in: identifiers(parsed.data.operatorId) },
      ...req.dataScope,
      role: 'operator',
      active: { $ne: false },
      banned: { $ne: true },
    },
    { projection: { name: 1, email: 1 } }
  );
  if (!operator || typeof operator.name !== 'string' || !operator.name.trim())
    return validationError(res, 'That operator is not eligible for assignment');

  const current = await db
    .collection('collectionRequests')
    .findOne({ ...req.dataScope, requestNumber: number }, { projection: { _id: 1, isDemo: 1, customerId: 1, status: 1, operator: 1 } });
  if (!current) return notFound(res);
  if (!canAdminTransition(current.status, 'assign')) return statusConflict(res);
  const at = new Date();
  const result = await db.collection('collectionRequests').findOneAndUpdate(
    { ...req.dataScope, requestNumber: number, status: current.status },
    {
      $set: {
        status: 'SCHEDULED',
        operator: {
          id: String(operator._id),
          name: operator.name.trim(),
          email: operator.email,
          assignedAt: at,
        },
        'pickup.scheduledDate': parsed.data.scheduledDate,
        'pickup.scheduledTime': parsed.data.scheduledTime,
        'pickup.scheduledAt': scheduledAt,
        updatedAt: at,
      },
      ...(current.status === 'APPROVED'
        ? { $push: { statusHistory: audit('SCHEDULED', req.adminId, at) } }
        : {}),
    },
    { returnDocument: 'after' }
  );
  if (!result) return statusConflict(res);
  const event = {
    request: result,
    isDemo: result.isDemo,
    createdAt: result.updatedAt,
    eventKey: `request-assigned:${String(result._id)}:${result.updatedAt?.getTime()}`,
  };
  const changedOperator = Boolean(current.operator?.id && current.operator.id !== String(operator._id));
  const newAssignment = !current.operator?.id || changedOperator;
  await Promise.all([
    notifyRecipients(db, [requestRecipient(result, 'customer')], {
      ...event,
      type: newAssignment ? 'OPERATOR_ASSIGNED' : 'PICKUP_RESCHEDULED',
      title: newAssignment ? (changedOperator ? 'Pickup operator updated' : 'Operator assigned') : 'Pickup schedule updated',
      message: !newAssignment
        ? `Pickup ${result.requestNumber} is scheduled for ${result.pickup.scheduledDate} at ${result.pickup.scheduledTime}.`
        : changedOperator
        ? `A different operator is now assigned to pickup ${result.requestNumber}.`
        : `An operator has been assigned to pickup ${result.requestNumber}.`,
    }),
    notifyRecipients(db, [requestRecipient(result, 'operator')], {
      ...event,
      type: newAssignment ? (changedOperator ? 'OPERATOR_ASSIGNMENT_CHANGED' : 'OPERATOR_ASSIGNED') : 'PICKUP_RESCHEDULED',
      title: newAssignment ? (changedOperator ? 'Pickup assignment changed' : 'New pickup assigned') : 'Pickup schedule updated',
      message: `Pickup ${result.requestNumber} is scheduled for ${result.pickup.scheduledDate} at ${result.pickup.scheduledTime}.`,
    }),
    ...(changedOperator ? [notifyRecipients(db, [{ id: current.operator.id, role: 'operator' }], {
      ...event,
      type: 'OPERATOR_ASSIGNMENT_CHANGED',
      title: 'Pickup assignment changed',
      message: `Pickup ${result.requestNumber} has been reassigned to another operator.`,
    })] : []),
  ]);
  return privateResponse(res, requestSummary(result));
}

export async function scheduleAdminRequest(req, res) {
  const number = requestNumber(req, res);
  if (!number) return;
  const schedule = parseSchedule(res, req.body, scheduleAdminRequestSchema);
  if (!schedule) return;
  const db = mongoose.connection.db;
  const current = await db
    .collection('collectionRequests')
    .findOne({ ...req.dataScope, requestNumber: number }, { projection: { _id: 1, isDemo: 1, customerId: 1, status: 1, operator: 1 } });
  if (!current) return notFound(res);
  if (!canAdminTransition(current.status, 'schedule') || !current.operator)
    return statusConflict(res);
  const at = new Date();
  const result = await db.collection('collectionRequests').findOneAndUpdate(
    { ...req.dataScope, requestNumber: number, status: 'SCHEDULED', 'operator.id': current.operator.id },
    {
      $set: {
        'pickup.scheduledDate': schedule.scheduledDate,
        'pickup.scheduledTime': schedule.scheduledTime,
        'pickup.scheduledAt': schedule.scheduledAt,
        updatedAt: at,
      },
    },
    { returnDocument: 'after' }
  );
  if (!result) return statusConflict(res);
  const event = {
    request: result,
    isDemo: result.isDemo,
    createdAt: result.updatedAt,
    eventKey: `request-rescheduled:${String(result._id)}:${result.updatedAt?.getTime()}`,
  };
  await Promise.all([
    notifyRecipients(db, [requestRecipient(result, 'customer')], {
      ...event,
      type: 'PICKUP_RESCHEDULED',
      title: 'Pickup schedule updated',
      message: `Pickup ${result.requestNumber} is now scheduled for ${result.pickup.scheduledDate} at ${result.pickup.scheduledTime}.`,
    }),
    notifyRecipients(db, [requestRecipient(result, 'operator')], {
      ...event,
      type: 'PICKUP_RESCHEDULED',
      title: 'Pickup schedule updated',
      message: `Pickup ${result.requestNumber} is now scheduled for ${result.pickup.scheduledDate} at ${result.pickup.scheduledTime}.`,
    }),
  ]);
  return privateResponse(res, requestSummary(result));
}
