import mongoose from 'mongoose';
import { z } from 'zod';
import { identifiers } from './customer-dashboard.js';
import { isSelectableServiceArea } from './service-area-rules.js';

const pageSize = 12;
const idSchema = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/);
export const serviceAreaQuerySchema = z.object({
  search: z.string().trim().max(100).default(''),
  status: z.enum(['ALL', 'ACTIVE', 'INACTIVE']).default('ALL'),
  sort: z.enum(['name_asc', 'name_desc', 'newest', 'oldest']).default('name_asc'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict();
export const serviceAreaCreateSchema = z.object({ name: z.string().trim().min(2).max(100), active: z.boolean() }).strict();
export const serviceAreaUpdateSchema = z.object({ name: z.string().trim().min(2).max(100) }).strict();
export const serviceAreaStatusSchema = z.object({ active: z.boolean() }).strict();

function response(res, data) { res.set('Cache-Control', 'private, no-store'); return res.json({ success: true, data }); }
function invalid(res, message) { return res.status(400).json({ success: false, message }); }
function areaId(req, res) {
  const parsed = idSchema.safeParse(req.params.areaId);
  if (!parsed.success) { invalid(res, 'Invalid service area ID'); return null; }
  return parsed.data;
}
function summary(area, totalPickupRequests = 0) {
  return { isDemo: area.isDemo === true, id: String(area._id), name: typeof area.name === 'string' ? area.name : '', active: area.active === true, createdAt: area.createdAt, updatedAt: area.updatedAt, totalPickupRequests };
}
export function nameKey(name, isDemo) {
  return (isDemo ? 'demo:' : '') + name.trim().toLocaleLowerCase('en');
}
async function ensureNameIndex(areas) {
  await areas.createIndex({ nameKey: 1 }, { name: 'unique_service_area_name_key', unique: true, partialFilterExpression: { nameKey: { $type: 'string' } } });
}
async function hasDuplicateName(areas, scope, name, exceptId) {
  const filter = { ...scope, name: { $regex: `^${RegExp.escape(name.trim())}$`, $options: 'i' } };
  if (exceptId) filter._id = { $ne: exceptId };
  return Boolean(await areas.findOne(filter, { projection: { _id: 1 } }));
}

export async function listAdminServiceAreas(req, res) {
  const parsed = serviceAreaQuerySchema.safeParse(req.query);
  if (!parsed.success) return invalid(res, 'Invalid service area filters');
  const query = parsed.data;
  const db = mongoose.connection.db;
  const areas = db.collection('serviceAreas');
  const requests = db.collection('collectionRequests');
  const filter = { ...req.dataScope };
  if (query.status === 'ACTIVE') filter.active = true;
  if (query.status === 'INACTIVE') filter.active = { $ne: true };
  if (query.search) filter.name = { $regex: RegExp.escape(query.search), $options: 'i' };
  const [totalServiceAreas, activeServiceAreas, inactiveServiceAreas, distinctRequestAreaIds, total, records] = await Promise.all([
    areas.countDocuments(req.dataScope),
    areas.countDocuments({ ...req.dataScope, active: true }),
    areas.countDocuments({ ...req.dataScope, active: { $ne: true } }),
    requests.distinct('pickup.serviceAreaId', req.dataScope),
    areas.countDocuments(filter),
    areas.find(filter, { projection: { isDemo: 1, name: 1, active: 1, createdAt: 1, updatedAt: 1 } })
      .sort(query.sort === 'oldest' ? { createdAt: 1, _id: 1 } : query.sort === 'newest' ? { createdAt: -1, _id: -1 } : query.sort === 'name_desc' ? { name: -1, _id: 1 } : { name: 1, _id: 1 })
      .skip((query.page - 1) * pageSize).limit(pageSize).toArray(),
  ]);
  const areasWithPickupRequests = distinctRequestAreaIds.length
    ? await areas.countDocuments({ ...req.dataScope, _id: { $in: distinctRequestAreaIds.flatMap(identifiers) } })
    : 0;
  const ids = records.flatMap((area) => identifiers(String(area._id)));
  const requestGroups = ids.length ? await requests.aggregate([
    { $match: { ...req.dataScope, 'pickup.serviceAreaId': { $in: ids } } },
    { $group: { _id: { $toString: '$pickup.serviceAreaId' }, total: { $sum: 1 } } },
  ]).toArray() : [];
  const counts = new Map(requestGroups.map((group) => [String(group._id), group.total]));
  return response(res, {
    stats: { totalServiceAreas, activeServiceAreas, inactiveServiceAreas, areasWithPickupRequests },
    areas: records.map((area) => summary(area, counts.get(String(area._id)) ?? 0)),
    total, page: query.page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
}

export async function createAdminServiceArea(req, res) {
  const parsed = serviceAreaCreateSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, 'Enter a service area name and status.');
  const areas = mongoose.connection.db.collection('serviceAreas');
  await ensureNameIndex(areas);
  if (await hasDuplicateName(areas, req.dataScope, parsed.data.name)) return res.status(409).json({ success: false, message: 'A service area with that name already exists.' });
  const now = new Date();
  const area = { isDemo: req.dataScope.isDemo === true, name: parsed.data.name, nameKey: nameKey(parsed.data.name, req.dataScope.isDemo === true), active: parsed.data.active, createdAt: now, updatedAt: now };
  try {
    const inserted = await areas.insertOne(area);
    return res.status(201).json({ success: true, data: summary({ ...area, _id: inserted.insertedId }) });
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ success: false, message: 'A service area with that name already exists.' });
    throw error;
  }
}

export async function updateAdminServiceArea(req, res) {
  const id = areaId(req, res);
  if (!id) return;
  const parsed = serviceAreaUpdateSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, 'Enter a service area name.');
  const areas = mongoose.connection.db.collection('serviceAreas');
  await ensureNameIndex(areas);
  const current = await areas.findOne({ ...req.dataScope, _id: { $in: identifiers(id) } }, { projection: { _id: 1 } });
  if (!current) return res.status(404).json({ success: false, message: 'Service area not found' });
  if (await hasDuplicateName(areas, req.dataScope, parsed.data.name, current._id)) return res.status(409).json({ success: false, message: 'A service area with that name already exists.' });
  try {
    const updated = await areas.findOneAndUpdate(
      { ...req.dataScope, _id: current._id },
      { $set: { name: parsed.data.name, nameKey: nameKey(parsed.data.name, req.dataScope.isDemo === true), updatedAt: new Date() } },
      { returnDocument: 'after', projection: { isDemo: 1, name: 1, active: 1, createdAt: 1, updatedAt: 1 } }
    );
    return response(res, summary(updated));
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ success: false, message: 'A service area with that name already exists.' });
    throw error;
  }
}

export async function updateAdminServiceAreaStatus(req, res) {
  const id = areaId(req, res);
  if (!id) return;
  const parsed = serviceAreaStatusSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, 'Choose a valid service area status.');
  const areas = mongoose.connection.db.collection('serviceAreas');
  const updated = await areas.findOneAndUpdate(
    { ...req.dataScope, _id: { $in: identifiers(id) } },
    { $set: { active: parsed.data.active, updatedAt: new Date() } },
    { returnDocument: 'after', projection: { isDemo: 1, name: 1, active: 1, createdAt: 1, updatedAt: 1 } }
  );
  if (!updated) return res.status(404).json({ success: false, message: 'Service area not found' });
  return response(res, summary(updated));
}
