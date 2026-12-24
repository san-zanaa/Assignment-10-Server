import mongoose from 'mongoose';
import { z } from 'zod';
import { identifiers } from './customer-dashboard.js';
import {
  serviceAreaId,
  serviceAreaKind,
  serviceAreaLabel,
  serviceAreaOperational,
  serviceAreaParentId,
  serviceAreaParentsOperational,
  validParentKind,
} from './service-area-hierarchy.js';

const pageSize = 12;
const idSchema = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/);
export const serviceAreaQuerySchema = z.object({
  search: z.string().trim().max(100).default(''),
  status: z.enum(['ALL', 'ACTIVE', 'INACTIVE']).default('ALL'),
  sort: z.enum(['name_asc', 'name_desc', 'newest', 'oldest']).default('name_asc'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict();
export const serviceAreaCreateSchema = z.object({
  name: z.string().trim().min(2).max(100),
  active: z.boolean().default(false),
  kind: z.enum(['city', 'zone', 'area']).default('area'),
  parentId: idSchema.optional(),
  verified: z.boolean().optional(),
}).strict();
export const serviceAreaUpdateSchema = z.object({ name: z.string().trim().min(2).max(100) }).strict();
export const serviceAreaStatusSchema = z.object({ active: z.boolean(), verified: z.boolean().optional() }).strict();

function response(res, data) { res.set('Cache-Control', 'private, no-store'); return res.json({ success: true, data }); }
function invalid(res, message) { return res.status(400).json({ success: false, message }); }
function areaId(req, res) {
  const parsed = idSchema.safeParse(req.params.areaId);
  if (!parsed.success) { invalid(res, 'Invalid service area ID'); return null; }
  return parsed.data;
}
function summary(area, totalPickupRequests = 0, byId = new Map()) {
  const parentId = serviceAreaParentId(area);
  const parent = parentId ? byId.get(parentId) : null;
  return {
    isDemo: area.isDemo === true,
    id: serviceAreaId(area),
    name: typeof area.name === 'string' ? area.name : '',
    kind: serviceAreaKind(area),
    parentId: parentId || undefined,
    parentName: parent?.name,
    pathName: serviceAreaLabel(area, byId),
    active: area.active === true,
    parentsOperational: serviceAreaParentsOperational(area, byId),
    operational: serviceAreaOperational(area, byId),
    createdAt: area.createdAt,
    updatedAt: area.updatedAt,
    totalPickupRequests,
  };
}
function nameKey(name, isDemo, kind, parentId) {
  // Legacy area keys stay compatible. A zone and a neighborhood can share a name.
  const prefix = kind === 'city' ? 'city:' : kind === 'zone' ? 'zone:' + parentId + ':' : '';
  return (isDemo ? 'demo:' : '') + prefix + name.trim().toLocaleLowerCase('en').replace(/[–—]/g, '-');
}
async function ensureNameIndex(areas) {
  await areas.createIndex({ nameKey: 1 }, { name: 'unique_service_area_name_key', unique: true, partialFilterExpression: { nameKey: { $type: 'string' } } });
}
async function findByName(areas, scope, { name, kind, parentId }, exceptId) {
  const pattern = RegExp.escape(name.trim()).replace(/[-–—]/g, '[-–—]');
  const filter = { ...scope, name: { $regex: '^' + pattern + '$', $options: 'i' } };
  filter.kind = kind === 'area' ? { $nin: ['city', 'zone'] } : kind;
  if (kind === 'zone') filter.parentId = { $in: identifiers(String(parentId)) };
  if (exceptId) filter._id = { $ne: exceptId };
  return areas.findOne(filter);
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
  const [totalServiceAreas, activeServiceAreas, inactiveServiceAreas, distinctRequestAreaIds, total, records, allRecords] = await Promise.all([
    areas.countDocuments(req.dataScope),
    areas.countDocuments({ ...req.dataScope, active: true }),
    areas.countDocuments({ ...req.dataScope, active: { $ne: true } }),
    requests.distinct('pickup.serviceAreaId', req.dataScope),
    areas.countDocuments(filter),
    areas.find(filter, { projection: { isDemo: 1, name: 1, kind: 1, parentId: 1, verified: 1, active: 1, createdAt: 1, updatedAt: 1 } })
      .sort(query.sort === 'oldest' ? { createdAt: 1, _id: 1 } : query.sort === 'newest' ? { createdAt: -1, _id: -1 } : query.sort === 'name_desc' ? { name: -1, _id: 1 } : { name: 1, _id: 1 })
      .skip((query.page - 1) * pageSize).limit(pageSize).toArray(),
    areas.find(req.dataScope, { projection: { isDemo: 1, name: 1, kind: 1, parentId: 1, verified: 1, active: 1, createdAt: 1, updatedAt: 1 } }).toArray(),
  ]);
  const byId = new Map(allRecords.map((area) => [serviceAreaId(area), area]));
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
    areas: records.map((area) => summary(area, counts.get(serviceAreaId(area)) ?? 0, byId)),
    parentOptions: allRecords
      .filter((area) => ['city', 'zone'].includes(serviceAreaKind(area)))
      .map((area) => summary(area, 0, byId)),
    total, page: query.page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
}

export async function createAdminServiceArea(req, res) {
  const parsed = serviceAreaCreateSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, 'Enter a service area name and status.');
  const areas = mongoose.connection.db.collection('serviceAreas');
  await ensureNameIndex(areas);
  const { kind, name, parentId, active, verified } = parsed.data;
  const records = await areas.find(req.dataScope).toArray();
  const byId = new Map(records.map((area) => [serviceAreaId(area), area]));
  const parent = parentId ? byId.get(parentId) : null;
  if ((parentId && !parent) || !validParentKind(kind, parent))
    return invalid(res, 'Choose a valid parent for this location.');
  if (active && parent && !serviceAreaOperational(parent, byId))
    return invalid(res, 'Activate the parent city or zone before making this record operational.');
  if (active && kind === 'area' && verified !== true)
    return invalid(res, 'Confirm collection availability before enabling bookings.');
  if (await findByName(areas, req.dataScope, parsed.data))
    return res.status(409).json({ success: false, message: 'A location with that name already exists.' });
  const now = new Date();
  const area = {
    isDemo: req.dataScope.isDemo === true,
    name: parsed.data.name,
    nameKey: nameKey(name, req.dataScope.isDemo === true, kind, parentId),
    kind: parsed.data.kind,
    ...(parent && { parentId: parent._id }),
    ...(kind === 'area' && { verified: active && verified === true }),
    active: parsed.data.active,
    createdAt: now,
    updatedAt: now,
  };
  try {
    const inserted = await areas.insertOne(area);
    const saved = { ...area, _id: inserted.insertedId };
    byId.set(serviceAreaId(saved), saved);
    return res.status(201).json({ success: true, data: summary(saved, 0, byId) });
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
  const current = await areas.findOne({ ...req.dataScope, _id: { $in: identifiers(id) } });
  if (!current) return res.status(404).json({ success: false, message: 'Service area not found' });
  if (await findByName(areas, req.dataScope, { ...current, kind: serviceAreaKind(current), name: parsed.data.name }, current._id)) return res.status(409).json({ success: false, message: 'A service area with that name already exists.' });
  try {
    const updated = await areas.findOneAndUpdate(
      { ...req.dataScope, _id: current._id },
      { $set: { name: parsed.data.name, nameKey: nameKey(parsed.data.name, req.dataScope.isDemo === true, serviceAreaKind(current), serviceAreaParentId(current)), updatedAt: new Date() } },
      { returnDocument: 'after', projection: { isDemo: 1, name: 1, kind: 1, parentId: 1, verified: 1, active: 1, createdAt: 1, updatedAt: 1 } }
    );
    const records = await areas.find(req.dataScope, { projection: { name: 1, kind: 1, parentId: 1, verified: 1, active: 1 } }).toArray();
    return response(res, summary(updated, 0, new Map(records.map((area) => [serviceAreaId(area), area]))));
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
  const records = await areas.find(req.dataScope).toArray();
  const byId = new Map(records.map((area) => [serviceAreaId(area), area]));
  const current = byId.get(id);
  if (!current) return res.status(404).json({ success: false, message: 'Service area not found' });
  const isArea = serviceAreaKind(current) === 'area';
  if (parsed.data.active && !serviceAreaParentsOperational(current, byId))
    return invalid(res, 'Activate the parent city or zone before making this record operational.');
  if (parsed.data.active && isArea && parsed.data.verified !== true)
    return invalid(res, 'Confirm collection availability before enabling bookings.');
  const updated = await areas.findOneAndUpdate(
    { ...req.dataScope, _id: current._id },
    { $set: {
      active: parsed.data.active,
      ...(isArea && { verified: parsed.data.active }),
      updatedAt: new Date(),
    } },
    { returnDocument: 'after' }
  );
  byId.set(id, updated);
  return response(res, summary(updated, 0, byId));
}

export async function seedServiceAreas(definitions) {
  const areas = mongoose.connection.db.collection('serviceAreas');
  const scope = { isDemo: { $ne: true } };
  await ensureNameIndex(areas);
  await areas.createIndex({ seedKey: 1 }, {
    name: 'unique_bangladesh_service_area_seed_key',
    unique: true,
    partialFilterExpression: { seedKey: { $type: 'string' } },
  });
  const ids = new Map();
  let created = 0;
  for (const { seedKey, name, kind, parentSeedKey } of definitions) {
    const parentId = ids.get(parentSeedKey);
    if (parentSeedKey && !parentId) throw new Error('Missing parent for ' + seedKey);
    const existing = await areas.findOne({ ...scope, seedKey }) ??
      await findByName(areas, scope, { name, kind, parentId });
    if (existing) {
      if (serviceAreaKind(existing) !== kind || serviceAreaParentId(existing) !== String(parentId ?? '') ||
          (existing.seedKey && existing.seedKey !== seedKey))
        throw new Error('Conflicting location for ' + seedKey);
      if (!existing.seedKey) {
        await areas.updateOne({ _id: existing._id, seedKey: { $exists: false } }, { $set: { seedKey } });
      }
      ids.set(seedKey, existing._id);
      continue;
    }
    const now = new Date();
    const result = await areas.findOneAndUpdate(
      { ...scope, seedKey },
      { $setOnInsert: {
        name, kind, nameKey: nameKey(name, false, kind, parentId),
        ...(parentId && { parentId }), isDemo: false, active: false,
        ...(kind === 'area' && { verified: false }), createdAt: now, updatedAt: now,
      } },
      { upsert: true, returnDocument: 'after', includeResultMetadata: true }
    );
    ids.set(seedKey, result.value._id);
    if (result.lastErrorObject.upserted) created++;
  }
  return { created, preserved: ids.size - created, total: ids.size };
}
