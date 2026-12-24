import mongoose from 'mongoose';
import { z } from 'zod';
import { identifiers } from './customer-dashboard.js';
import { isSelectableCategory } from './pickup-requests.js';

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
export const adminCategoryStatusSchema = z.object({ active: z.boolean(), approvedPricePerKg: z.number().optional() }).strict();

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
    .find({ active: true })
    .sort({ name: 1, _id: 1 }).toArray();
  const categories = new Map();
  for (const record of records) {
    if (!isSelectableCategory(record)) continue;
    const key = nameKey(record.name);
    if (record.isDemo && categories.has(key)) continue;
    categories.set(key, {
      id: String(record._id), name: record.name, description: record.description,
      ...(!record.serviceAreaId && { pricePerKg: record.pricePerKg }), isDemo: record.isDemo === true,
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
  return privateResponse(res, {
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
  const { active, approvedPricePerKg } = parsed.data;
  const now = new Date();
  const change = { active, updatedAt: now };
  if (active && current.serviceAreaId) {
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
