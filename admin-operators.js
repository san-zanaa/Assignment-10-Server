import mongoose from 'mongoose';
import { z } from 'zod';
import { identifiers } from './customer-dashboard.js';

const pageSize = 10;
const idSchema = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const busyStatuses = ['SCHEDULED', 'COLLECTED', 'AWAITING_PAYMENT', 'PAID'];
export const adminOperatorQuerySchema = z.object({
  search: z.string().trim().max(100).default(''),
  status: z.enum(['ALL', 'ACTIVE', 'INACTIVE', 'BANNED']).default('ALL'),
  sort: z.enum(['newest', 'oldest', 'name_asc', 'name_desc']).default('newest'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict();
export const adminOperatorProfileSchema = z.object({ name: z.string().trim().min(2).max(100) }).strict();
export const adminOperatorStatusSchema = z.object({ active: z.boolean() }).strict();

function response(res, data) { res.set('Cache-Control', 'private, no-store'); return res.json({ success: true, data }); }
function invalid(res, message) { return res.status(400).json({ success: false, message }); }
function operatorId(req, res) {
  const parsed = idSchema.safeParse(req.params.operatorId);
  if (!parsed.success) { invalid(res, 'Invalid operator ID'); return null; }
  return parsed.data;
}
function operatorFilter() { return { role: 'operator' }; }
function listFilter(query) {
  const filter = operatorFilter();
  if (query.status === 'ACTIVE') Object.assign(filter, { active: { $ne: false }, banned: { $ne: true } });
  if (query.status === 'INACTIVE') Object.assign(filter, { active: false, banned: { $ne: true } });
  if (query.status === 'BANNED') filter.banned = true;
  if (query.search) {
    const expression = new RegExp(RegExp.escape(query.search), 'i');
    filter.$or = [{ name: expression }, { email: expression }, { _id: { $in: identifiers(query.search) } }];
  }
  return filter;
}
function summary(user, counts = {}) {
  const restricted = user.banned === true;
  return {
    isDemo: user.isDemo === true,
    id: String(user._id),
    name: typeof user.name === 'string' ? user.name : '',
    email: typeof user.email === 'string' ? user.email : '',
    image: typeof user.image === 'string' ? user.image : undefined,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    status: restricted ? 'BANNED' : user.active === false ? 'INACTIVE' : 'ACTIVE',
    currentAssignedRequests: counts.currentAssignedRequests ?? 0,
    completedPickups: counts.completedPickups ?? 0,
    latestActivityAt: counts.latestActivityAt,
  };
}
function idValues(users) { return users.flatMap((user) => identifiers(String(user._id))); }
function statsByOperator(groups) { return new Map(groups.map((group) => [String(group._id), group])); }

async function assignmentsFor(users, scope) {
  const ids = idValues(users);
  if (!ids.length) return new Map();
  const groups = await mongoose.connection.db.collection('collectionRequests').aggregate([
    { $match: { ...scope, 'operator.id': { $in: ids } } },
    { $sort: { updatedAt: -1, createdAt: -1, _id: -1 } },
    { $group: {
      _id: { $toString: '$operator.id' },
      currentAssignedRequests: { $sum: { $cond: [{ $in: ['$status', busyStatuses] }, 1, 0] } },
      completedPickups: { $sum: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, 1, 0] } },
      latestActivityAt: { $first: { $ifNull: ['$updatedAt', '$createdAt'] } },
    } },
  ]).toArray();
  return statsByOperator(groups);
}

export async function listAdminOperators(req, res) {
  const parsed = adminOperatorQuerySchema.safeParse(req.query);
  if (!parsed.success) return invalid(res, 'Invalid operator filters');
  const query = parsed.data;
  const db = mongoose.connection.db;
  const users = db.collection('user');
  const requests = db.collection('collectionRequests');
  const base = { ...req.dataScope, ...operatorFilter() };
  const [totalOperators, activeOperators, inactiveOperators, operators, completedPickups, assignedOperatorIds] = await Promise.all([
    users.countDocuments(base),
    users.countDocuments({ ...base, active: { $ne: false }, banned: { $ne: true } }),
    users.countDocuments({ ...base, active: false, banned: { $ne: true } }),
    users.find({ ...req.dataScope, ...listFilter(query) }, { projection: { isDemo: 1, name: 1, email: 1, image: 1, createdAt: 1, updatedAt: 1, active: 1, banned: 1 } })
      .sort(query.sort === 'oldest' ? { createdAt: 1, _id: 1 } : query.sort === 'name_asc' ? { name: 1, _id: 1 } : query.sort === 'name_desc' ? { name: -1, _id: 1 } : { createdAt: -1, _id: -1 })
      .skip((query.page - 1) * pageSize).limit(pageSize).toArray(),
    requests.countDocuments({ ...req.dataScope, 'operator.id': { $exists: true }, status: 'COMPLETED' }),
    requests.distinct('operator.id', { ...req.dataScope, status: { $in: busyStatuses }, 'operator.id': { $exists: true } }),
  ]);
  const perOperator = await assignmentsFor(operators, req.dataScope);
  const currentlyAssignedOperators = assignedOperatorIds.length
    ? await users.countDocuments({ ...base, active: { $ne: false }, banned: { $ne: true }, _id: { $in: assignedOperatorIds.flatMap(identifiers) } })
    : 0;
  const availableOperators = Math.max(0, activeOperators - currentlyAssignedOperators);
  const filter = { ...req.dataScope, ...listFilter(query) };
  const total = await users.countDocuments(filter);
  return response(res, {
    stats: { totalOperators, activeOperators, inactiveOperators, currentlyAssignedOperators, availableOperators, completedPickups },
    operators: operators.map((user) => summary(user, perOperator.get(String(user._id)))),
    total, page: query.page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
}

async function findOperator(id, scope) {
  return mongoose.connection.db.collection('user').findOne(
    { ...scope, _id: { $in: identifiers(id) }, role: 'operator' },
    { projection: { isDemo: 1, name: 1, email: 1, image: 1, createdAt: 1, updatedAt: 1, active: 1, banned: 1 } }
  );
}

export async function getAdminOperator(req, res) {
  const id = operatorId(req, res);
  if (!id) return;
  const operator = await findOperator(id, req.dataScope);
  if (!operator) return res.status(404).json({ success: false, message: 'Operator not found' });
  const requests = mongoose.connection.db.collection('collectionRequests');
  const assigned = { ...req.dataScope, 'operator.id': String(operator._id) };
  const [history, currentCount, completedCount] = await Promise.all([
    requests.find(assigned, { projection: { isDemo: 1, requestNumber: 1, customer: 1, status: 1, 'pickup.address': 1, 'pickup.serviceAreaName': 1, 'categories.categoryName': 1, 'categories.actualWeight': 1, 'categories.estimatedWeight': 1, createdAt: 1, updatedAt: 1 } }).sort({ updatedAt: -1, createdAt: -1, _id: -1 }).limit(20).toArray(),
    requests.countDocuments({ ...assigned, status: { $in: busyStatuses } }),
    requests.countDocuments({ ...assigned, status: 'COMPLETED' }),
  ]);
  return response(res, {
    operator: summary(operator, { currentAssignedRequests: currentCount, completedPickups: completedCount }),
    serviceArea: null,
    phone: null,
    requests: history.map((item) => ({
      isDemo: item.isDemo === true,
      requestNumber: item.requestNumber,
      customerName: item.customer?.name,
      status: item.status,
      pickupAddress: item.pickup?.address,
      serviceAreaName: item.pickup?.serviceAreaName,
      categories: (item.categories ?? []).map((line) => ({ categoryName: line.categoryName, estimatedWeight: line.estimatedWeight, actualWeight: line.actualWeight })),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })),
  });
}

export async function updateAdminOperatorProfile(req, res) {
  const id = operatorId(req, res);
  if (!id) return;
  const parsed = adminOperatorProfileSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, 'Enter a name between 2 and 100 characters.');
  const updated = await mongoose.connection.db.collection('user').findOneAndUpdate(
    { ...req.dataScope, _id: { $in: identifiers(id) }, role: 'operator' },
    { $set: { name: parsed.data.name, updatedAt: new Date() } },
    { returnDocument: 'after', projection: { isDemo: 1, name: 1, email: 1, image: 1, createdAt: 1, updatedAt: 1, active: 1, banned: 1 } }
  );
  if (!updated) return res.status(404).json({ success: false, message: 'Operator not found' });
  return response(res, summary(updated));
}

export async function updateAdminOperatorStatus(req, res) {
  const id = operatorId(req, res);
  if (!id) return;
  const parsed = adminOperatorStatusSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, 'Choose a valid operator account status.');
  const current = await findOperator(id, req.dataScope);
  if (!current) return res.status(404).json({ success: false, message: 'Operator not found' });
  if (current.banned === true) return res.status(409).json({ success: false, message: 'This account is restricted by authentication settings and cannot be changed here.' });
  const requests = mongoose.connection.db.collection('collectionRequests');
  const activeAssigned = await requests.countDocuments({ ...req.dataScope, 'operator.id': String(current._id), status: { $in: busyStatuses } });
  if (!parsed.data.active && activeAssigned > 0) return res.status(409).json({ success: false, message: `This operator still has ${activeAssigned} active assigned request(s). Reassign or complete them before deactivation.` });
  const updated = await mongoose.connection.db.collection('user').findOneAndUpdate(
    { ...req.dataScope, _id: current._id, role: 'operator', banned: { $ne: true } },
    { $set: { active: parsed.data.active, updatedAt: new Date() } },
    { returnDocument: 'after', projection: { isDemo: 1, name: 1, email: 1, image: 1, createdAt: 1, updatedAt: 1, active: 1, banned: 1 } }
  );
  if (!updated) return res.status(409).json({ success: false, message: 'Operator account changed. Refresh and try again.' });
  return response(res, summary(updated));
}
