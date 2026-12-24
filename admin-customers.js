import mongoose from 'mongoose';
import { z } from 'zod';
import { optionalDateQuery } from './admin-query.js';
import { buildCustomerImpact } from './customer-recycling-impact.js';
import { identifiers } from './customer-dashboard.js';

const pageSize = 10;
const safeId = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const adminCustomerQuerySchema = z.object({
  search: z.string().trim().max(100).default(''),
  status: z.enum(['ALL', 'ACTIVE', 'INACTIVE', 'BANNED']).default('ALL'),
  from: optionalDateQuery,
  to: optionalDateQuery,
  sort: z.enum(['newest', 'oldest', 'name_asc', 'name_desc']).default('newest'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict().refine((query) => !query.from || !query.to || query.from <= query.to, 'Invalid registration date range');

export const adminCustomerProfileSchema = z.object({
  name: z.string().trim().min(2).max(100),
}).strict();

export const adminCustomerStatusSchema = z.object({ active: z.boolean() }).strict();

function privateResponse(res, data) {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data });
}

function customerId(req, res) {
  const parsed = safeId.safeParse(req.params.customerId);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'Invalid customer ID' });
    return null;
  }
  return parsed.data;
}

function baseCustomerFilter() { return { role: { $in: ['customer', null] } }; }

function applyFilters(query) {
  const filter = baseCustomerFilter();
  if (query.status === 'ACTIVE') {
    filter.active = { $ne: false };
    filter.banned = { $ne: true };
  } else if (query.status === 'INACTIVE') {
    filter.active = false;
    filter.banned = { $ne: true };
  } else if (query.status === 'BANNED') filter.banned = true;
  if (query.from || query.to) {
    filter.createdAt = {};
    if (query.from) filter.createdAt.$gte = new Date(`${query.from}T00:00:00+06:00`);
    if (query.to) filter.createdAt.$lt = new Date(new Date(`${query.to}T00:00:00+06:00`).getTime() + 86400000);
  }
  if (query.search) {
    const expression = new RegExp(RegExp.escape(query.search), 'i');
    filter.$or = [{ name: expression }, { email: expression }, { _id: { $in: identifiers(query.search) } }];
  }
  return filter;
}

function safeCustomer(user, counts = {}) {
  const banned = user.banned === true;
  const active = !banned && user.active !== false;
  return {
    isDemo: user.isDemo === true,
    id: String(user._id),
    name: typeof user.name === 'string' ? user.name : '',
    email: typeof user.email === 'string' ? user.email : '',
    image: typeof user.image === 'string' ? user.image : undefined,
    createdAt: user.createdAt,
    status: banned ? 'BANNED' : active ? 'ACTIVE' : 'INACTIVE',
    ...counts,
  };
}

function countMap(groups) {
  return new Map(groups.map((group) => [String(group._id), group]));
}

export async function listAdminCustomers(req, res) {
  const parsed = adminCustomerQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Invalid customer filters or date range' });
  const query = parsed.data;
  const db = mongoose.connection.db;
  const users = db.collection('user');
  const requests = db.collection('collectionRequests');
  const base = { ...req.dataScope, ...baseCustomerFilter() };
  const recentFrom = new Date(Date.now() - 30 * 86400000);
  const [totalCustomers, activeCustomers, inactiveCustomers, recentlyRegistered, requestedCustomers, total, records] = await Promise.all([
    users.countDocuments(base),
    users.countDocuments({ ...base, active: { $ne: false }, banned: { $ne: true } }),
    users.countDocuments({ ...base, active: false, banned: { $ne: true } }),
    users.countDocuments({ ...base, createdAt: { $gte: recentFrom } }),
    requests.distinct('customerId', req.dataScope),
    users.countDocuments({ ...req.dataScope, ...applyFilters(query) }),
    users.find({ ...req.dataScope, ...applyFilters(query) }, { projection: { isDemo: 1, name: 1, email: 1, image: 1, createdAt: 1, active: 1, banned: 1 } })
      .sort(query.sort === 'oldest' ? { createdAt: 1, _id: 1 } : query.sort === 'name_asc' ? { name: 1, _id: 1 } : query.sort === 'name_desc' ? { name: -1, _id: 1 } : { createdAt: -1, _id: -1 })
      .skip((query.page - 1) * pageSize).limit(pageSize).toArray(),
  ]);
  const matchingRequested = requestedCustomers.length
    ? await users.countDocuments({ ...base, _id: { $in: requestedCustomers.flatMap(identifiers) } })
    : 0;
  const ids = records.flatMap((user) => identifiers(String(user._id)));
  const requestGroups = ids.length ? await requests.aggregate([
    { $match: { ...req.dataScope, customerId: { $in: ids } } },
    { $sort: { createdAt: -1, _id: -1 } },
    { $group: {
      _id: { $toString: '$customerId' },
      totalRequests: { $sum: 1 },
      completedRequests: { $sum: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, 1, 0] } },
      latestRequestAt: { $max: '$createdAt' },
      latestRequestNumber: { $first: '$requestNumber' },
      latestPickupPhone: { $first: '$pickup.phone' },
    } },
  ]).toArray() : [];
  const requestsByCustomer = countMap(requestGroups);
  const customers = records.map((user) => {
    const counts = requestsByCustomer.get(String(user._id));
    return safeCustomer(user, {
      totalRequests: counts?.totalRequests ?? 0,
      completedRequests: counts?.completedRequests ?? 0,
      latestRequestAt: counts?.latestRequestAt,
      latestRequestNumber: counts?.latestRequestNumber,
      latestPickupPhone: counts?.latestPickupPhone,
    });
  });
  return privateResponse(res, {
    stats: { totalCustomers, activeCustomers, inactiveCustomers, recentlyRegistered, customersWithRequests: matchingRequested },
    customers, total, page: query.page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
}

async function findCustomer(id, scope) {
  return mongoose.connection.db.collection('user').findOne(
    { ...scope, _id: { $in: identifiers(id) }, ...baseCustomerFilter() },
    { projection: { isDemo: 1, name: 1, email: 1, image: 1, createdAt: 1, updatedAt: 1, active: 1, banned: 1 } }
  );
}

export async function getAdminCustomer(req, res) {
  const id = customerId(req, res);
  if (!id) return;
  const user = await findCustomer(id, req.dataScope);
  if (!user) return res.status(404).json({ success: false, message: 'Customer not found' });
  const owner = { ...req.dataScope, customerId: { $in: identifiers(String(user._id)) } };
  const requests = mongoose.connection.db.collection('collectionRequests');
  const [history, groups, verifiedRecyclingRequests] = await Promise.all([
    requests.find(owner, { projection: { isDemo: 1, requestNumber: 1, status: 1, paymentStatus: 1, categories: 1, 'pickup.phone': 1, createdAt: 1, updatedAt: 1, estimatedFee: 1, finalFee: 1 } }).sort({ createdAt: -1, _id: -1 }).limit(10).toArray(),
    requests.aggregate([{ $match: owner }, { $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
    requests.find({ ...owner, status: 'COMPLETED', paymentStatus: 'PAID' }, { projection: { isDemo: 1, requestNumber: 1, status: 1, paymentStatus: 1, statusHistory: 1, categories: 1 } }).toArray(),
  ]);
  const counts = { total: 0, completed: 0, cancelledOrRejected: 0 };
  for (const group of groups) {
    counts.total += group.count;
    if (group._id === 'COMPLETED') counts.completed += group.count;
    if (group._id === 'CANCELLED' || group._id === 'REJECTED') counts.cancelledOrRejected += group.count;
  }
  const recycling = buildCustomerImpact(verifiedRecyclingRequests);
  return privateResponse(res, {
    customer: safeCustomer(user, counts),
    requests: history.map((request) => ({
      isDemo: request.isDemo === true,
      requestNumber: request.requestNumber,
      status: request.status,
      paymentStatus: request.paymentStatus,
      categories: (request.categories ?? []).map((line) => ({ categoryName: line.categoryName, estimatedWeight: line.estimatedWeight, actualWeight: line.actualWeight })),
      pickupPhone: request.pickup?.phone,
      createdAt: request.createdAt,
      updatedAt: request.updatedAt,
      estimatedFee: request.estimatedFee,
      finalFee: request.finalFee,
    })),
    recyclingImpact: recycling.summary,
  });
}

export async function updateAdminCustomerProfile(req, res) {
  const id = customerId(req, res);
  if (!id) return;
  const parsed = adminCustomerProfileSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Enter a name between 2 and 100 characters.' });
  const result = await mongoose.connection.db.collection('user').findOneAndUpdate(
    { ...req.dataScope, _id: { $in: identifiers(id) }, ...baseCustomerFilter() },
    { $set: { name: parsed.data.name, updatedAt: new Date() } },
    { returnDocument: 'after', projection: { isDemo: 1, name: 1, email: 1, image: 1, createdAt: 1, active: 1, banned: 1 } }
  );
  if (!result) return res.status(404).json({ success: false, message: 'Customer not found' });
  return privateResponse(res, safeCustomer(result));
}

export async function updateAdminCustomerStatus(req, res) {
  const id = customerId(req, res);
  if (!id) return;
  const parsed = adminCustomerStatusSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Choose a valid account status.' });
  const current = await findCustomer(id, req.dataScope);
  if (!current) return res.status(404).json({ success: false, message: 'Customer not found' });
  if (current.banned === true) return res.status(409).json({ success: false, message: 'This account is restricted by the authentication system and cannot be changed here.' });
  const result = await mongoose.connection.db.collection('user').findOneAndUpdate(
    { ...req.dataScope, _id: current._id, ...baseCustomerFilter(), banned: { $ne: true } },
    { $set: { active: parsed.data.active, updatedAt: new Date() } },
    { returnDocument: 'after', projection: { isDemo: 1, name: 1, email: 1, image: 1, createdAt: 1, active: 1, banned: 1 } }
  );
  if (!result) return res.status(409).json({ success: false, message: 'Customer account changed. Refresh and try again.' });
  return privateResponse(res, safeCustomer(result));
}
