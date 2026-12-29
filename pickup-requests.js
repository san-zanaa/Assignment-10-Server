import { createHash, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import sharp from 'sharp';
import { z } from 'zod';
import { identifiers } from './customer-dashboard.js';
import { maximumWeightKg as maxWeight } from './recycling-rules.js';
import { isSelectableServiceArea } from './service-area-rules.js';
import { selectableServiceAreas, serviceAreaId } from './service-area-hierarchy.js';
import { notifyAdministrators, notifyRecipients, requestRecipient } from './notifications.js';

export const maxCategories = 10;
export { maxWeight };
export const maxPrice = 100000;
const currency = 'BDT';
const idSchema = z.string().trim().min(1).max(100);
export const twoDecimals = (value) =>
  Math.abs(value * 100 - Math.round(value * 100)) < 0.000001;
const maxPhotoBytes = 1024 * 1024;
const photoSchema = z.string().max(Math.ceil(maxPhotoBytes / 3) * 4 + 32)
  .regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/, 'Choose a JPEG, PNG or WebP photo.')
  .optional();

async function normalizePhoto(photo) {
  if (!photo) return undefined;
  const [header, encoded] = photo.split(',');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > maxPhotoBytes || bytes.toString('base64') !== encoded) throw new Error('Invalid photo');
  const image = sharp(bytes, { failOn: 'error', limitInputPixels: 16000000 });
  const metadata = await image.metadata();
  if (header !== 'data:image/' + metadata.format + ';base64' || (metadata.pages ?? 1) > 1)
    throw new Error('Invalid photo type');
  const normalized = await image.rotate().resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 }).toBuffer();
  return 'data:image/webp;base64,' + normalized.toString('base64');
}

function quoteFor(areaId, lines) {
  return createHash('sha256').update(JSON.stringify([areaId, lines.map(line => [
    line.categoryId, line.categoryName, line.estimatedWeight, line.unitPrice,
  ])])).digest('hex');
}

export const pickupSchema = z
  .object({
    idempotencyKey: z.uuid(),
    quote: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    categories: z
      .array(
        z
          .object({
            categoryId: idSchema,
            estimatedWeight: z
              .number()
              .min(0.01)
              .max(maxWeight)
              .refine(twoDecimals, 'Use up to two decimal places'),
            notes: z.string().trim().max(500).optional().default(''),
            image: photoSchema,
          })
          .strict()
      )
      .min(1)
      .max(maxCategories)
      .refine(lines => lines.reduce((sum, line) => sum + (line.image ? Buffer.byteLength(line.image.split(',')[1], 'base64') : 0), 0) <= 2 * maxPhotoBytes, 'Photos must total 2 MB or less.')
      .refine(
        (lines) =>
          new Set(lines.map((line) => line.categoryId)).size === lines.length,
        'Select each category only once'
      ),
    contactName: z.string().trim().min(2).max(100),
    phone: z
      .string()
      .trim()
      .regex(/^\+?[0-9][0-9 ()-]{6,19}$/, 'Enter a valid phone number')
      .refine((value) => {
        const digits = value.replace(/\D/g, '');
        return digits.length >= 7 && digits.length <= 15;
      }, 'Enter a valid phone number'),
    serviceAreaId: idSchema,
    address: z.string().trim().min(10).max(500),
    preferredDate: z.iso.date(),
    preferredTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    instructions: z.string().trim().max(1000).optional().default(''),
  })
  .strict();
export const pickupEstimateSchema = z.object({
  serviceAreaId: idSchema.optional(),
  categories: z.array(z.object({
    categoryId: idSchema,
    estimatedWeight: z.number().min(0.01).max(maxWeight).refine(twoDecimals, 'Use up to two decimal places'),
  }).strict()).min(1).max(maxCategories).refine(
    (lines) => new Set(lines.map((line) => line.categoryId)).size === lines.length,
    'Select each category only once',
  ),
}).strict();

function bookableCategory(record) {
  return (
    typeof record.name === 'string' &&
    record.name.trim() &&
    typeof record.pricePerKg === 'number' &&
    Number.isFinite(record.pricePerKg) &&
    record.pricePerKg >= 0 &&
    record.pricePerKg <= maxPrice &&
    twoDecimals(record.pricePerKg)
  );
}

export function isSelectableCategory(record, areaId) {
  if (record?.active !== true || !bookableCategory(record)) return false;
  if (!record.serviceAreaId) return true;
  return record.approvedPricePerKg === record.pricePerKg &&
    Boolean(record.approvedAt && record.approvedBy) &&
    (areaId === undefined || String(record.serviceAreaId) === areaId);
}

const categoryFields = {
  name: 1, pricePerKg: 1, active: 1, serviceAreaId: 1,
  approvedPricePerKg: 1, approvedAt: 1, approvedBy: 1, collectionFees: 1, isDemo: 1,
};

function categoriesForArea(categories, areaId) {
  const available = [];
  for (const category of categories) {
    if (category.active !== true) continue;
    const fee = category.serviceAreaId && String(category.serviceAreaId) === areaId
      ? category
      : category.collectionFees?.find(entry => entry.serviceAreaId === areaId);
    // Demo accounts use their own standalone demo catalogue.
    const record = fee ? { ...fee, _id: category._id, name: category.name, description: category.description }
      : category.isDemo === true ? category : null;
    if (record && isSelectableCategory(record, areaId)) available.push(record);
  }
  return available;
}

export function calculateFee(lines, weightField) {
  const total = lines.reduce((sum, line) =>
    sum + Math.round(line[weightField] * 100) * Math.round(line.unitPrice * 100), 0);
  return Math.round(total / 100) / 100;
}

export async function pickupOptions(req, res) {
  const db = mongoose.connection.db;
  const query = z.object({ serviceAreaId: idSchema.optional() }).strict().safeParse(req.query ?? {});
  if (!query.success) return res.status(400).json({ success: false, message: 'Choose a valid service area.' });
  const { serviceAreaId: selectedId } = query.data;
  const [categories, areaRecords] = await Promise.all([
    db
      .collection('categories')
      .find(req.dataScope, { projection: { ...categoryFields, description: 1 } })
      .sort({ name: 1, _id: 1 })
      .toArray(),
    db.collection('serviceAreas')
      .find(req.dataScope, { projection: { name: 1, kind: 1, parentId: 1, verified: 1, active: 1 } })
      .toArray(),
  ]);
  const areas = selectableServiceAreas(areaRecords)
    .filter(isSelectableServiceArea)
    .sort((left, right) => left.displayName.localeCompare(right.displayName, 'en'));
  const selected = areas.find(area => serviceAreaId(area) === selectedId);
  if (selectedId && !selected)
    return res.status(422).json({ success: false, message: 'This service area is unavailable. Select another area.' });
  const available = selected
    ? categoriesForArea(categories, selectedId)
    : categories.filter(category => category.active === true && typeof category.name === 'string' && category.name.trim());
  res.set('Cache-Control', 'private, no-store');
  return res.json({
    success: true,
    data: {
      categories: available
        .map((category) => ({
          id: String(category._id),
          name: category.name.trim(),
          ...(typeof category.description === 'string' && category.description.trim() ? { description: category.description.trim() } : {}),
          ...(selected && { pricePerKg: category.pricePerKg }),
          ...(selected && category.serviceAreaId && { serviceAreaId: String(category.serviceAreaId) }),
        })),
      serviceAreas: areas
        .map((area) => ({ id: serviceAreaId(area), name: area.displayName.trim() })),
      currency,
      maxCategories,
      maxWeight,
      minDate: new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 10),
    },
  });
}

export async function estimatePickupRequest(req, res) {
  const parsed = pickupEstimateSchema.safeParse(req.body);
  if (!parsed.success)
    return res.status(400).json({ success: false, message: 'Check the selected categories and estimated weights.' });
  const db = mongoose.connection.db;
  const categories = await db.collection('categories').find({
    _id: { $in: parsed.data.categories.flatMap((line) => identifiers(line.categoryId)) },
    ...req.dataScope,
  }, { projection: categoryFields }).toArray();
  const { serviceAreaId: selectedId } = parsed.data;
  const areas = await db.collection('serviceAreas').find(req.dataScope).toArray();
  if (!selectableServiceAreas(areas).some(area => serviceAreaId(area) === selectedId))
    return res.status(422).json({ success: false, message: 'Choose an available service area for this fee.' });
  const catalog = new Map(categoriesForArea(categories, selectedId)
    .map(category => [String(category._id), category]));
  if (parsed.data.categories.some((line) => !catalog.has(line.categoryId)))
    return res.status(422).json({ success: false, message: 'One or more waste categories are unavailable or no longer have a configured price. Refresh and choose active categories.' });
  const lines = parsed.data.categories.map((line) => {
    const category = catalog.get(line.categoryId);
    return {
      categoryId: String(category._id),
      categoryName: category.name.trim(),
      estimatedWeight: line.estimatedWeight,
      unitPrice: category.pricePerKg,
      estimatedFee: calculateFee([{ estimatedWeight: line.estimatedWeight, unitPrice: category.pricePerKg }], 'estimatedWeight'),
    };
  });
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data: { lines, estimatedFee: calculateFee(lines, 'estimatedWeight'), currency, quote: quoteFor(selectedId, lines) } });
}

let indexesPromise;
async function ensureRequestIndexes(collection) {
  indexesPromise ??= collection
    .createIndexes([
      {
        key: { 'operator.id': 1, status: 1, collectionDate: -1, _id: -1 },
        name: 'operator_collection_history',
      },
      {
        key: { customerId: 1, createdAt: -1, _id: -1 },
        name: 'customer_request_history',
      },
      {
        key: { customerId: 1, idempotencyKey: 1 },
        name: 'unique_customer_submission',
        unique: true,
        partialFilterExpression: { idempotencyKey: { $type: 'string' } },
      },
      {
        key: { requestNumber: 1 },
        name: 'unique_request_number',
        unique: true,
        partialFilterExpression: { requestNumber: { $type: 'string' } },
      },
    ])
    .catch((error) => {
      indexesPromise = undefined;
      throw error;
    });
  await indexesPromise;
}

function requestResponse(res, request, replayed) {
  res.set('Cache-Control', 'private, no-store');
  return res.status(replayed ? 200 : 201).json({
    success: true,
    data: {
      isDemo: request.isDemo === true,
      id: String(request._id),
      requestNumber: request.requestNumber,
      status: request.status,
      paymentStatus: request.paymentStatus,
      estimatedFee: request.estimatedFee,
      currency,
    },
  });
}

function replayResponse(res, request, payloadHash) {
  if (request.payloadHash !== payloadHash)
    return res
      .status(409)
      .json({
        success: false,
        message:
          'This submission has already been used with different details. Check your requests before creating another.',
      });
  return requestResponse(res, request, true);
}

export async function createPickupRequest(req, res) {
  const parsed = pickupSchema.safeParse(req.body);
  if (!parsed.success)
    return res
      .status(400)
      .json({
        success: false,
        message: parsed.error.issues.some(issue => issue.path.includes('image'))
          ? 'Choose a valid JPEG, PNG or WebP photo of up to 1 MB per material.'
          : 'Check the pickup request fields.',
        errors: parsed.error.issues.map((issue) => ({
          field: issue.path.join('.'),
          message: issue.message,
        })),
      });
  const { idempotencyKey, ...details } = parsed.data;
  const payloadHash = createHash('sha256')
    .update(JSON.stringify(details))
    .digest('hex');
  const db = mongoose.connection.db;
  const requests = db.collection('collectionRequests');
  const ownerKey = { ...req.dataScope, customerId: req.customerId, idempotencyKey };
  const existing = await requests.findOne(ownerKey);
  if (existing) return replayResponse(res, existing, payloadHash);

  // Bangladesh pickup times are interpreted in Asia/Dhaka (UTC+06:00).
  const pickupAt = new Date(
    `${details.preferredDate}T${details.preferredTime}:00+06:00`
  );
  if (!Number.isFinite(pickupAt.getTime()) || pickupAt <= new Date())
    return res
      .status(400)
      .json({
        success: false,
        message: 'Choose a pickup date and time in the future.',
      });

  const [categories, areaRecords] = await Promise.all([
    db
      .collection('categories')
      .find(
        {
          _id: {
            $in: details.categories.flatMap((line) =>
              identifiers(line.categoryId)
            ),
          },
          ...req.dataScope,
        },
        { projection: categoryFields }
      )
      .toArray(),
    db.collection('serviceAreas')
      .find(req.dataScope, { projection: { name: 1, kind: 1, parentId: 1, verified: 1, active: 1 } })
      .toArray(),
  ]);
  const serviceArea = selectableServiceAreas(areaRecords)
    .find((area) => serviceAreaId(area) === details.serviceAreaId);
  if (!serviceArea || !isSelectableServiceArea(serviceArea))
    return res
      .status(422)
      .json({
        success: false,
        message:
          'The selected service area is no longer available. Choose an active service area.',
      });
  const catalog = new Map(
    categoriesForArea(categories, details.serviceAreaId)
      .map((category) => [String(category._id), category])
  );
  if (details.categories.some((line) => !catalog.has(line.categoryId)))
    return res
      .status(422)
      .json({
        success: false,
        message:
          'One or more waste categories are unavailable or do not have a configured price. Refresh the form and select active categories.',
      });

  const snapshots = details.categories.map((line) => {
    const category = catalog.get(line.categoryId);
    const unitPrice = category.pricePerKg;
    return {
      categoryId: String(category._id),
      categoryName: category.name.trim(),
      estimatedWeight: line.estimatedWeight,
      unitPrice,
      notes: line.notes,
      processingStatus: 'PENDING',
    };
  });
  if (details.quote && details.quote !== quoteFor(details.serviceAreaId, snapshots))
    return res.status(422).json({ success: false, message: 'The collection rates changed. Edit details and review the updated estimate before submitting.' });
  for (const [index, line] of details.categories.entries()) {
    if (!line.image) continue;
    try {
      snapshots[index].image = await normalizePhoto(line.image);
    } catch {
      return res.status(400).json({ success: false, message: 'Check the photo for ' + snapshots[index].categoryName + '. Use a valid JPEG, PNG or WebP up to 1 MB and 16 megapixels.' });
    }
  }
  const now = new Date();
  const request = {
    ...ownerKey,
    isDemo: req.dataScope?.isDemo === true,
    payloadHash,
    requestNumber: `ECO-${randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase()}`,
    customer: {
      name: req.customerProfile.name,
      email: req.customerProfile.email,
    },
    categories: snapshots,
    estimatedFee: calculateFee(snapshots, 'estimatedWeight'),
    currency,
    pickup: {
      contactName: details.contactName,
      phone: details.phone,
      serviceAreaId: String(serviceArea._id),
      serviceAreaName: serviceArea.displayName.trim(),
      address: details.address,
      preferredDate: details.preferredDate,
      preferredTime: details.preferredTime,
      preferredAt: pickupAt,
      instructions: details.instructions,
    },
    status: 'REQUESTED',
    statusHistory: [{ status: 'REQUESTED', at: now, actorId: req.customerId }],
    paymentStatus: 'UNPAID',
    createdAt: now,
    updatedAt: now,
  };
  await ensureRequestIndexes(requests);
  try {
    const result = await requests.insertOne(request);
    const saved = { ...request, _id: result.insertedId };
    const event = {
      request: saved,
      isDemo: saved.isDemo,
      createdAt: now,
      eventKey: `request-submitted:${String(saved._id)}`,
    };
    await Promise.all([
      notifyRecipients(db, [requestRecipient(saved, 'customer')], {
        ...event,
        type: 'REQUEST_SUBMITTED',
        title: 'Pickup request submitted',
        message: `Your pickup request ${saved.requestNumber} was submitted successfully.`,
      }),
      notifyAdministrators(db, {
        ...event,
        type: 'REQUEST_SUBMITTED',
        title: 'New pickup request',
        message: `Pickup request ${saved.requestNumber} is waiting for review.`,
      }),
    ]);
    return requestResponse(res, saved, false);
  } catch (error) {
    if (error.code !== 11000) throw error;
    const saved = await requests.findOne(ownerKey);
    if (!saved) throw error;
    return replayResponse(res, saved, payloadHash);
  }
}
