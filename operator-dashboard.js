import mongoose from 'mongoose';
const openStatuses = ['REQUESTED', 'APPROVED', 'SCHEDULED'];
const busyStatuses = ['REQUESTED', 'APPROVED', 'SCHEDULED', 'COLLECTED', 'AWAITING_PAYMENT', 'PAID'];

function dhakaDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

function dhakaMidnight(date) {
  return new Date(`${date}T00:00:00+06:00`);
}

function dateBounds(date) {
  const start = dhakaMidnight(date);
  return { $gte: start, $lt: new Date(start.getTime() + 86400000) };
}

function weekStart(date) {
  const [year, month, day] = date.split('-').map(Number);
  const value = new Date(Date.UTC(year, month - 1, day));
  const daysSinceMonday = (value.getUTCDay() + 6) % 7;
  value.setUTCDate(value.getUTCDate() - daysSinceMonday);
  return value.toISOString().slice(0, 10);
}

function response(res, data) {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data });
}

export async function getOperatorDashboard(req, res) {
  if (mongoose.connection.readyState !== 1)
    return res.status(503).json({ success: false, message: 'Database unavailable' });

  // operatorId comes only from requireOperator's verified JWT subject.
  const assigned = { ...req.dataScope, ...operatorAssignmentFilter(req.operatorId) };
  const requests = mongoose.connection.db.collection('collectionRequests');
  const today = dhakaDate();
  const monthStart = `${today.slice(0, 7)}-01`;
  const monthParts = monthStart.split('-').map(Number);
  const nextMonthStart = new Date(Date.UTC(monthParts[0], monthParts[1], 1)).toISOString().slice(0, 10);
  const startOfWeek = weekStart(today);
  const [totalAssigned, newAssigned, scheduledPickups, completedPickups, pendingPickups,
    todayRequests, recentRequests, actualTotals, scheduledRemaining, completedThisWeek] = await Promise.all([
    requests.countDocuments(assigned),
    requests.countDocuments({ ...assigned, 'operator.assignedAt': { $gte: new Date(Date.now() - 7 * 86400000) } }),
    requests.countDocuments({ ...assigned, status: 'SCHEDULED' }),
    requests.countDocuments({ ...assigned, status: 'COMPLETED' }),
    requests.countDocuments({ ...assigned, status: { $in: openStatuses } }),
    requests.find(
      { ...assigned, status: 'SCHEDULED', 'pickup.scheduledAt': dateBounds(today) },
      { projection: { isDemo: 1, requestNumber: 1, customer: 1, status: 1, categories: 1, 'pickup.address': 1, 'pickup.scheduledDate': 1, 'pickup.scheduledTime': 1, 'pickup.scheduledAt': 1 } },
    ).sort({ 'pickup.scheduledAt': 1, _id: 1 }).limit(100).toArray(),
    requests.find(
      assigned,
      { projection: { isDemo: 1, requestNumber: 1, customer: 1, status: 1, categories: 1, 'pickup.scheduledDate': 1, 'pickup.preferredDate': 1, createdAt: 1, updatedAt: 1 } },
    ).sort({ updatedAt: -1, createdAt: -1, _id: -1 }).limit(6).toArray(),
    requests.aggregate([
      { $match: assigned },
      { $set: {
        collectionDate: {
          $let: {
            vars: {
              events: {
                $filter: {
                  input: { $cond: [{ $isArray: '$statusHistory' }, '$statusHistory', []] },
                  as: 'event',
                  cond: { $eq: ['$$event.status', 'COLLECTED'] },
                },
              },
            },
            in: { $ifNull: [{ $arrayElemAt: ['$$events.at', 0] }, null] },
          },
        },
      } },
      { $unwind: { path: '$categories', preserveNullAndEmptyArrays: true } },
      { $group: {
        _id: null,
        totalActualWeight: { $sum: { $cond: [{ $and: [{ $isNumber: '$categories.actualWeight' }, { $gte: ['$categories.actualWeight', 0] }, { $in: ['$status', ['COLLECTED', 'AWAITING_PAYMENT', 'PAID', 'COMPLETED']] }] }, '$categories.actualWeight', 0] } },
        monthActualWeight: { $sum: { $cond: [{ $and: [{ $isNumber: '$categories.actualWeight' }, { $gte: ['$categories.actualWeight', 0] }, { $in: ['$status', ['COLLECTED', 'AWAITING_PAYMENT', 'PAID', 'COMPLETED']] }, { $gte: ['$collectionDate', dhakaMidnight(monthStart)] }, { $lt: ['$collectionDate', dhakaMidnight(nextMonthStart)] }] }, '$categories.actualWeight', 0] } },
      } },
    ]).toArray(),
    requests.countDocuments({ ...assigned, status: 'SCHEDULED', 'pickup.scheduledAt': { $gte: dhakaMidnight(today) } }),
    requests.countDocuments({ ...assigned, status: 'COMPLETED', 'statusHistory': { $elemMatch: { status: 'COMPLETED', at: { $gte: dhakaMidnight(startOfWeek) } } } }),
  ]);

  const actual = actualTotals[0] ?? {};
  const mapRequest = (request) => ({
    isDemo: request.isDemo === true,
    requestNumber: request.requestNumber,
    customerName: request.customer?.name ?? request.pickup?.contactName ?? 'Customer',
    categories: (request.categories ?? []).map((category) => ({
      categoryName: category.categoryName,
      estimatedWeight: category.estimatedWeight,
      actualWeight: category.actualWeight,
      recyclableWeight: category.recyclableWeight,
      nonRecyclableWeight: category.nonRecyclableWeight,
      processingStatus: category.processingStatus,
    })),
    pickupAddress: request.pickup?.address ?? '',
    pickupDate: request.pickup?.scheduledDate ?? request.pickup?.preferredDate ?? null,
    scheduledTime: request.pickup?.scheduledTime ?? null,
    status: request.status,
  });

  return response(res, {
    date: today,
    operator: {
      name: req.authProfile?.name ?? '',
      image: req.authProfile?.image,
      status: req.authProfile?.active === false ? 'INACTIVE' : 'ACTIVE',
    },
    stats: {
      totalAssignedRequests: totalAssigned,
      newAssignedRequests: newAssigned,
      scheduledPickups,
      completedPickups,
      pendingPickups,
      totalActualWeightKg: actual.totalActualWeight ?? 0,
    },
    todaySchedule: todayRequests.map(mapRequest),
    recentRequests: recentRequests.map(mapRequest),
    progress: {
      completedThisWeek,
      remainingScheduledPickups: scheduledRemaining,
      actualWeightThisMonthKg: actual.monthActualWeight ?? 0,
    },
  });
}

export function operatorAssignmentFilter(operatorId) {
  return { 'operator.id': String(operatorId) };
}
