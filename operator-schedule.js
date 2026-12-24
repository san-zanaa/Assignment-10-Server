import mongoose from 'mongoose';
import { operatorRequestStatuses } from './operator-requests.js';
import { operatorAssignedFilter } from './operator-requests.js';
import { z } from 'zod';

const dateSchema = z.union([z.literal(''), z.iso.date()]);
export const operatorScheduleQuerySchema = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  status: z.enum(['ALL', ...operatorRequestStatuses]).default('ALL'),
  upcomingDate: dateSchema.default(''),
}).strict().refine((query) => query.from <= query.to && dateStart(query.to).getTime() - dateStart(query.from).getTime() <= 62 * 86400000, 'Schedule range is invalid');

function dateStart(date) {
  return new Date(`${date}T00:00:00+06:00`);
}

function nextDate(date) {
  return new Date(dateStart(date).getTime() + 86400000);
}

function dhakaDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

function privateResponse(res, data) {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data });
}

function requestSummary(request) {
  return {
    isDemo: request.isDemo === true,
    requestNumber: request.requestNumber,
    customerName: request.customer?.name ?? request.pickup?.contactName ?? 'Customer',
    customerPhone: request.pickup?.phone ?? '',
    categories: (request.categories ?? []).map((line) => ({
      categoryName: line.categoryName ?? 'Waste category',
      estimatedWeight: line.estimatedWeight,
    })),
    pickupAddress: request.pickup?.address ?? '',
    serviceAreaName: request.pickup?.serviceAreaName ?? '',
    scheduledDate: request.pickup?.scheduledDate ?? null,
    scheduledTime: request.pickup?.scheduledTime ?? null,
    scheduledAt: request.pickup?.scheduledAt ?? null,
    status: request.status,
  };
}

export function operatorScheduleFilter(operatorId, from, to, status = 'ALL') {
  return {
    ...operatorAssignedFilter(operatorId),
    'pickup.scheduledAt': { $gte: dateStart(from), $lt: nextDate(to) },
    ...(status === 'ALL' ? {} : { status }),
  };
}

export function operatorUpcomingFilter(operatorId, upcomingDate = '', status = 'ALL') {
  return {
    ...operatorAssignedFilter(operatorId),
    status: status === 'ALL' ? 'SCHEDULED' : status,
    'pickup.scheduledAt': upcomingDate
      ? { $gte: dateStart(upcomingDate), $lt: nextDate(upcomingDate) }
      : { $gte: new Date() },
  };
}

export async function getOperatorSchedule(req, res) {
  const parsed = operatorScheduleQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Invalid schedule range or filters' });
  if (mongoose.connection.readyState !== 1)
    return res.status(503).json({ success: false, message: 'Database unavailable' });

  const query = parsed.data;
  const today = dhakaDate();
  const requests = mongoose.connection.db.collection('collectionRequests');
  const assigned = { ...req.dataScope, ...operatorAssignedFilter(req.operatorId) };
  const schedule = { ...req.dataScope, ...operatorScheduleFilter(req.operatorId, query.from, query.to) };
  const upcomingFilter = { ...req.dataScope, ...operatorUpcomingFilter(req.operatorId, query.upcomingDate, query.status) };
  const [scheduledToday, upcomingPickups, completedPickupsToday, pendingPickups, overduePickups,
    events, upcomingTotal, upcoming] = await Promise.all([
    requests.countDocuments({ ...assigned, status: 'SCHEDULED', 'pickup.scheduledAt': { $gte: dateStart(today), $lt: nextDate(today) } }),
    requests.countDocuments({ ...assigned, status: 'SCHEDULED', 'pickup.scheduledAt': { $gte: new Date() } }),
    requests.countDocuments({ ...assigned, status: { $in: ['COLLECTED', 'AWAITING_PAYMENT', 'PAID', 'COMPLETED'] }, collectionDate: { $gte: dateStart(today), $lt: nextDate(today) } }),
    requests.countDocuments({ ...assigned, status: 'SCHEDULED' }),
    requests.countDocuments({ ...assigned, status: 'SCHEDULED', 'pickup.scheduledAt': { $lt: new Date() } }),
    requests.find(schedule, { projection: {
      isDemo: 1, requestNumber: 1, customer: 1, categories: 1, pickup: 1, status: 1,
    } }).sort({ 'pickup.scheduledAt': 1, _id: 1 }).toArray(),
    requests.countDocuments(upcomingFilter),
    requests.find(upcomingFilter, { projection: {
      isDemo: 1, requestNumber: 1, customer: 1, categories: 1, pickup: 1, status: 1,
    } }).sort({ 'pickup.scheduledAt': 1, _id: 1 }).limit(20).toArray(),
  ]);

  return privateResponse(res, {
    today,
    stats: { scheduledToday, upcomingPickups, completedPickupsToday, pendingPickups, overduePickups },
    events: events.map(requestSummary),
    upcoming: upcoming.map(requestSummary),
    upcomingTotal,
    upcomingLimit: 20,
    range: { from: query.from, to: query.to },
  });
}
