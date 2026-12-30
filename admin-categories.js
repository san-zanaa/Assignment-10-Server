import mongoose from 'mongoose';
import { z } from 'zod';
import { identifiers } from './customer-dashboard.js';
import { isSelectableCategory } from './pickup-requests.js';
import { selectableServiceAreas, serviceAreaId } from './service-area-hierarchy.js';

const pageSize = 12;
const maximumPrice = 100000;
const categoryIdSchema = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/);
const validPrice = (value) => Number.isFinite(value) && Math.abs(value * 100 - Math.round(value * 100)) < 0.000001;

export const adminCategoryQuerySchema = z.object({
  search: z.string().trim().max(100).default(''),
  status: z.enum(['ALL', 'ACTIVE', 'INACTIVE']).default('ALL'),
  sort: z.enum(['name_asc', 'name_desc', 'newest', 'oldest']).default('name_asc'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict();

export const adminCategoryCreateSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().min(10).max(1000),
  pricePerKg: z.number().min(0).max(maximumPrice).refine(validPrice, 'Price can have at most two decimal places'),
  active: z.boolean(),
}).strict();

export const adminCategoryUpdateSchema = adminCategoryCreateSchema.omit({ active: true });
const areaFeeSchema = z.object({
  serviceAreaId: categoryIdSchema,
  pricePerKg: adminCategoryCreateSchema.shape.pricePerKg,
}).strict();
export const adminCategoryStatusSchema = z.object({
  active: z.boolean(),
  approvedPricePerKg: z.number().optional(),
  serviceAreaId: categoryIdSchema.optional(),
}).strict();

async function operationalAreas(scope) {
  const records = await mongoose.connection.db.collection('serviceAreas').find(scope).toArray();
  return selectableServiceAreas(records).map(area => ({ id: serviceAreaId(area), name: area.displayName }));
}

function areaFee(category, id) {
  if (category.serviceAreaId && String(category.serviceAreaId) === id) return category;
  return category.collectionFees?.find(fee => fee.serviceAreaId === id);
}

function feeStatus(fee, name) {
  if (['DRAFT', 'PENDING', 'APPROVED', 'DEACTIVATED'].includes(fee.status)) return fee.status;
  if (fee.approvedAt && fee.approvedBy && fee.approvedPricePerKg === fee.pricePerKg)
    return isSelectableCategory({ ...fee, name }) ? 'APPROVED' : 'DEACTIVATED';
  return fee.active === true ? 'PENDING' : 'DRAFT';
}

async function saveAreaFee(req, res, category, areaId, price, active) {
  if (req.dataScope.isDemo === true) return invalid(res, 'Switch to live data to manage collection fees.');
  if (category.serviceAreaId && String(category.serviceAreaId) !== areaId)
    return invalid(res, 'This category belongs to a different service area.');
  const existing = areaFee(category, areaId);
  const publishing = active === true;
  if (active !== undefined && !existing) return invalid(res, 'Save a collection fee before changing its status.');
  if (active !== false && !(await operationalAreas(req.dataScope)).some(area => area.id === areaId))
    return invalid(res, 'Choose an operational service area.');
  if (publishing && (price !== existing.pricePerKg || !areaFeeSchema.shape.pricePerKg.safeParse(price).success))
    return invalid(res, 'Review and approve the saved collection fee.');
  const now = new Date();
  const fee = {
    serviceAreaId: areaId,
    pricePerKg: active === undefined ? price : existing.pricePerKg,
    active: publishing,
    status: active === undefined ? 'DRAFT' : publishing ? 'APPROVED' : 'DEACTIVATED',
    ...(publishing && { approvedPricePerKg: price, approvedBy: req.adminId, approvedAt: now }),
  };
  const primary = Boolean(category.serviceAreaId);
  const collectionFees = [...(category.collectionFees ?? []).filter(entry => entry.serviceAreaId !== areaId), fee];
  const withdrawnLastFee = !publishing && existing?.active === true &&
    !collectionFees.some(entry => isSelectableCategory({ ...entry, name: category.name }));
  const change = primary
    ? { $set: { ...fee, updatedAt: now }, ...(!publishing && { $unset: { approvedBy: '', approvedAt: '', approvedPricePerKg: '' } }) }
    : { $set: {
        collectionFees,
        // Publishing is an explicit approval, never a side effect of saving a draft.
        ...(publishing && { active: true }),
        ...(withdrawnLastFee && { active: false }),
        updatedAt: now,
      } };
  const saved = await mongoose.connection.db.collection('categories').findOneAndUpdate(
    { ...req.dataScope, _id: category._id, updatedAt: category.updatedAt },
    change, { returnDocument: 'after' }
  );
  if (!saved) return res.status(409).json({ success: false, message: 'The fee changed. Refresh and review the latest amount.' });
  return privateResponse(res, { categoryId: String(category._id), serviceAreaId: areaId, pricePerKg: fee.pricePerKg, active: fee.active });
}

function privateResponse(res, data) { res.set('Cache-Control', 'private, no-store'); return res.json({ success: true, data }); }
function invalid(res, message) { return res.status(400).json({ success: false, message }); }
function categoryId(req, res) {
  const result = categoryIdSchema.safeParse(req.params.categoryId);
  if (!result.success) { invalid(res, 'Invalid category ID'); return null; }
  return result.data;
}
function isActive(record) { return record.active === true; }
function categorySummary(category) {
  return {
    isDemo: category.isDemo === true,
    id: String(category._id),
    name: typeof category.name === 'string' ? category.name : '',
    description: typeof category.description === 'string' ? category.description : '',
    pricePerKg: typeof category.pricePerKg === 'number' ? category.pricePerKg : null,
    active: isActive(category),
    ...(category.serviceAreaId && { serviceAreaId: String(category.serviceAreaId), pendingApproval: !category.approvedAt }),
    createdAt: category.createdAt,
    updatedAt: category.updatedAt,
  };
}
export function nameKey(name, isDemo) {
  return (isDemo ? 'demo:' : '') + name.trim().toLocaleLowerCase('en');
}
async function ensureNameIndex(categories) {
  await categories.createIndex({ nameKey: 1 }, {
    name: 'unique_category_name_key',
    unique: true,
    partialFilterExpression: { nameKey: { $type: 'string' } },
  });
}
async function duplicateName(categories, scope, name, exceptId) {
  const filter = { ...scope, name: { $regex: `^${RegExp.escape(name.trim())}$`, $options: 'i' } };
  if (exceptId) filter._id = { $ne: exceptId };
  return Boolean(await categories.findOne(filter, { projection: { _id: 1 } }));
}

export async function publicCategories(_req, res) {
  const records = await mongoose.connection.db.collection('categories')
    .find({ active: true }, { timeoutMS: 2500 })
    .sort({ name: 1, _id: 1 }).toArray();
  const categories = new Map();
  for (const record of records) {
    if (!isSelectableCategory(record)) continue;
    const key = nameKey(record.name);
    if (record.isDemo && categories.has(key)) continue;
    categories.set(key, {
      id: String(record._id), name: record.name, description: typeof record.description === 'string' ? record.description : '',
      ...(!record.serviceAreaId && !record.collectionFees?.length && { pricePerKg: record.pricePerKg }), isDemo: record.isDemo === true,
    });
  }
  return privateResponse(res, [...categories.values()]);
}

export async function listAdminCategories(req, res) {
  const parsed = adminCategoryQuerySchema.safeParse(req.query);
  if (!parsed.success) return invalid(res, 'Invalid category filters');
  const query = parsed.data;
  const categories = mongoose.connection.db.collection('categories');
  const filter = { ...req.dataScope };
  if (query.status === 'ACTIVE') filter.active = true;
  if (query.status === 'INACTIVE') filter.active = { $ne: true };
  if (query.search) filter.name = { $regex: RegExp.escape(query.search), $options: 'i' };
  const [totalCategories, activeCategories, inactiveCategories, pricingConfigurations, total, records] = await Promise.all([
    categories.countDocuments(req.dataScope),
    categories.countDocuments({ ...req.dataScope, active: true }),
    categories.countDocuments({ ...req.dataScope, active: { $ne: true } }),
    categories.countDocuments({ ...req.dataScope, pricePerKg: { $type: 'number', $gte: 0, $lte: maximumPrice } }),
    categories.countDocuments(filter),
    categories.find(filter, { projection: { isDemo: 1, name: 1, description: 1, pricePerKg: 1, active: 1, serviceAreaId: 1, approvedAt: 1, createdAt: 1, updatedAt: 1 } })
      .sort(query.sort === 'oldest' ? { createdAt: 1, _id: 1 } : query.sort === 'newest' ? { createdAt: -1, _id: -1 } : query.sort === 'name_desc' ? { name: -1, _id: 1 } : { name: 1, _id: 1 })
      .skip((query.page - 1) * pageSize).limit(pageSize).toArray(),
  ]);
  const areaIds = records.filter(record => record.serviceAreaId).flatMap(record => identifiers(String(record.serviceAreaId)));
  const areas = areaIds.length ? await mongoose.connection.db.collection('serviceAreas')
    .find({ ...req.dataScope, _id: { $in: areaIds } }, { projection: { name: 1 } }).toArray() : [];
  const areaNames = new Map(areas.map(area => [String(area._id), area.name]));
  const feeCatalog = req.dataScope.isDemo === true ? [] : await categories.find(req.dataScope, {
    projection: { name: 1, description: 1, serviceAreaId: 1, collectionFees: 1, pricePerKg: 1, active: 1, status: 1, approvedAt: 1, approvedBy: 1, approvedPricePerKg: 1 },
  }).sort({ name: 1 }).toArray();
  const feeAreas = req.dataScope.isDemo === true ? [] : await operationalAreas(req.dataScope);
  return privateResponse(res, {
    feeAreas,
    feeCatalog: feeCatalog.map(category => ({
      id: String(category._id), name: category.name, description: category.description ?? '',
      active: category.active === true,
      ...(category.serviceAreaId && { serviceAreaId: String(category.serviceAreaId) }),
      fees: [...(category.serviceAreaId ? [category] : []), ...(category.collectionFees ?? [])].map(fee => ({
        serviceAreaId: String(fee.serviceAreaId), pricePerKg: fee.pricePerKg,
        active: isSelectableCategory({ ...fee, name: category.name }),
        status: feeStatus(fee, category.name),
      })),
    })),
    stats: { totalCategories, activeCategories, inactiveCategories, pricingConfigurations },
    categories: records.map(record => ({
      ...categorySummary(record),
      areaName: areaNames.get(String(record.serviceAreaId)),
    })),
    total, page: query.page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
}

export async function createAdminCategory(req, res) {
  const parsed = adminCategoryCreateSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, 'Check the category name, description, price and status.');
  const categories = mongoose.connection.db.collection('categories');
  if (parsed.data.active && req.dataScope.isDemo !== true)
    return invalid(res, 'Save the category as inactive and approve a service-area fee before publishing.');
  await ensureNameIndex(categories);
  if (await duplicateName(categories, req.dataScope, parsed.data.name)) return res.status(409).json({ success: false, message: 'A category with that name already exists.' });
  const now = new Date();
  const category = {
    isDemo: req.dataScope.isDemo === true,
    name: parsed.data.name,
    nameKey: nameKey(parsed.data.name, req.dataScope.isDemo === true),
    description: parsed.data.description,
    pricePerKg: parsed.data.pricePerKg,
    active: parsed.data.active,
    createdAt: now,
    updatedAt: now,
  };
  try {
    const result = await categories.insertOne(category);
    return res.status(201).json({ success: true, data: categorySummary({ ...category, _id: result.insertedId }) });
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ success: false, message: 'A category with that name already exists.' });
    throw error;
  }
}

export async function updateAdminCategory(req, res) {
  const id = categoryId(req, res);
  if (!id) return;
  if (Object.hasOwn(req.body ?? {}, 'fee')) {
    const input = z.object({ fee: areaFeeSchema }).strict().safeParse(req.body);
    if (!input.success) return invalid(res, 'Choose an area and enter a valid fee in BDT/kg.');
    const current = await mongoose.connection.db.collection('categories').findOne({ ...req.dataScope, _id: { $in: identifiers(id) } });
    if (!current) return res.status(404).json({ success: false, message: 'Category not found' });
    const { serviceAreaId, pricePerKg } = input.data.fee;
    return saveAreaFee(req, res, current, serviceAreaId, pricePerKg);
  }
  const parsed = adminCategoryUpdateSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, 'Check the category name, description and price.');
  const categories = mongoose.connection.db.collection('categories');
  await ensureNameIndex(categories);
  const ids = identifiers(id);
  const current = await categories.findOne({ ...req.dataScope, _id: { $in: ids } });
  if (!current) return res.status(404).json({ success: false, message: 'Category not found' });
  if (await duplicateName(categories, req.dataScope, parsed.data.name, current._id)) return res.status(409).json({ success: false, message: 'A category with that name already exists.' });
  try {
    const resetApproval = current.serviceAreaId &&
      (current.pricePerKg !== parsed.data.pricePerKg || current.name !== parsed.data.name);
    const updated = await categories.findOneAndUpdate(
      { ...req.dataScope, _id: current._id, updatedAt: current.updatedAt },
      {
        $set: { ...parsed.data, nameKey: nameKey(parsed.data.name, req.dataScope.isDemo === true), updatedAt: new Date(),
          ...(resetApproval && { active: false }) },
        ...(resetApproval && { $unset: { approvedPricePerKg: '', approvedAt: '', approvedBy: '' } }),
      },
      { returnDocument: 'after', projection: { isDemo: 1, name: 1, nameKey: 1, description: 1, pricePerKg: 1, active: 1, serviceAreaId: 1, approvedAt: 1, createdAt: 1, updatedAt: 1 } }
    );
    if (!updated) return res.status(409).json({ success: false, message: 'The category changed. Refresh before editing.' });
    return privateResponse(res, categorySummary(updated));
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ success: false, message: 'A category with that name already exists.' });
    throw error;
  }
}

export async function updateAdminCategoryStatus(req, res) {
  const id = categoryId(req, res);
  if (!id) return;
  const parsed = adminCategoryStatusSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, 'Choose a valid category status.');
  const categories = mongoose.connection.db.collection('categories');
  const current = await categories.findOne({ ...req.dataScope, _id: { $in: identifiers(id) } });
  if (!current) return res.status(404).json({ success: false, message: 'Category not found' });
  const { active, approvedPricePerKg, serviceAreaId } = parsed.data;
  if (serviceAreaId) return saveAreaFee(req, res, current, serviceAreaId, approvedPricePerKg, active);
  const now = new Date();
  const change = { active, updatedAt: now };
  if (active && !current.serviceAreaId && current.isDemo !== true) {
    const areas = await operationalAreas(req.dataScope);
    const hasApprovedFee = current.collectionFees?.some(fee =>
      areas.some(area => area.id === fee.serviceAreaId) &&
      isSelectableCategory({ ...fee, name: current.name }, fee.serviceAreaId)
    );
    if (!hasApprovedFee) return invalid(res, 'Approve a collection fee for an operational service area first.');
  }
  if (active && current.serviceAreaId) {
    if (!(await operationalAreas(req.dataScope)).some(area => area.id === String(current.serviceAreaId)))
      return invalid(res, 'Choose an operational service area.');
    if (approvedPricePerKg !== current.pricePerKg || !validPrice(approvedPricePerKg) || approvedPricePerKg < 0 || approvedPricePerKg > maximumPrice)
      return invalid(res, 'Review and explicitly approve the current collection fee.');
    Object.assign(change, { approvedPricePerKg, approvedAt: now, approvedBy: req.adminId });
  }
  const updated = await categories.findOneAndUpdate(
    { ...req.dataScope, _id: current._id, updatedAt: current.updatedAt, pricePerKg: current.pricePerKg },
    { $set: change },
    { returnDocument: 'after' }
  );
  if (!updated) return res.status(409).json({ success: false, message: 'The category changed. Review the current fee again.' });
  return privateResponse(res, categorySummary(updated));
}
