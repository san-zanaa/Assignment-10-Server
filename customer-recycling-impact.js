import mongoose from 'mongoose';
import { identifiers } from './customer-dashboard.js';

const maximumWeightKg = 10000;
const recentLimit = 30;
const monthFormatter = new Intl.DateTimeFormat('en-CA', {
  month: '2-digit',
  timeZone: 'Asia/Dhaka',
  year: 'numeric',
});

function toHundredths(value) {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > maximumWeightKg
  )
    return null;
  const hundredths = Math.round(value * 100);
  return Math.abs(hundredths / 100 - value) < 1e-8 ? hundredths : null;
}

function eventDate(request, status) {
  const events = Array.isArray(request.statusHistory)
    ? request.statusHistory
    : [];
  const event = events.findLast(
    (entry) => entry?.status === status && entry.at instanceof Date
  );
  return event?.at ?? null;
}

function safeCategoryName(value) {
  return typeof value === 'string' && value.trim()
    ? value.trim().slice(0, 120)
    : 'Unspecified category';
}

function monthKey(value) {
  if (!(value instanceof Date)) return null;
  const parts = Object.fromEntries(
    monthFormatter.formatToParts(value).map(({ type, value: part }) => [type, part])
  );
  return `${parts.year}-${parts.month}`;
}

export function buildCustomerImpact(requests) {
  let totalCollected = 0;
  let totalRecyclable = 0;
  let totalNonRecyclable = 0;
  let completedCollections = 0;
  const categories = new Map();
  const months = new Map();
  const recentRecords = [];

  for (const request of requests) {
    if (
      request.status !== 'COMPLETED' ||
      request.paymentStatus !== 'PAID' ||
      !Array.isArray(request.categories) ||
      request.categories.length === 0
    )
      continue;

    const lines = request.categories.map((line) => {
      const actual = toHundredths(line?.actualWeight);
      const recyclable = toHundredths(line?.recyclableWeight);
      const nonRecyclable = toHundredths(line?.nonRecyclableWeight);
      if (
        line?.processingStatus !== 'PROCESSED' ||
        actual === null ||
        recyclable === null ||
        nonRecyclable === null ||
        recyclable + nonRecyclable !== actual
      )
        return null;
      return {
        name: safeCategoryName(line.categoryName),
        actual,
        recyclable,
        nonRecyclable,
      };
    });
    if (lines.some((line) => line === null)) continue;

    completedCollections += 1;
    const collectedAt = eventDate(request, 'COLLECTED');
    const completedAt = eventDate(request, 'COMPLETED');
    const month = monthKey(completedAt);
    for (const line of lines) {
      totalCollected += line.actual;
      totalRecyclable += line.recyclable;
      totalNonRecyclable += line.nonRecyclable;

      const category = categories.get(line.name) ?? {
        categoryName: line.name,
        collectedWeight: 0,
        recyclableWeight: 0,
        nonRecyclableWeight: 0,
      };
      category.collectedWeight += line.actual;
      category.recyclableWeight += line.recyclable;
      category.nonRecyclableWeight += line.nonRecyclable;
      categories.set(line.name, category);

      if (month) {
        const current = months.get(month) ?? 0;
        months.set(month, current + line.recyclable);
      }
      recentRecords.push({
        requestNumber: request.requestNumber,
        categoryName: line.name,
        actualWeight: line.actual / 100,
        recyclableWeight: line.recyclable / 100,
        nonRecyclableWeight: line.nonRecyclable / 100,
        collectionDate: collectedAt,
      });
    }
  }

  const categoryBreakdown = [...categories.values()]
    .map((category) => ({
      ...category,
      collectedWeight: category.collectedWeight / 100,
      recyclableWeight: category.recyclableWeight / 100,
      nonRecyclableWeight: category.nonRecyclableWeight / 100,
    }))
    .sort((a, b) => b.collectedWeight - a.collectedWeight);
  recentRecords.sort(
    (a, b) =>
      (b.collectionDate?.getTime() ?? 0) -
      (a.collectionDate?.getTime() ?? 0)
  );

  return {
    summary: {
      totalCollectedWeight: totalCollected / 100,
      recyclableWeight: totalRecyclable / 100,
      nonRecyclableWeight: totalNonRecyclable / 100,
      recyclingRate:
        totalCollected > 0
          ? Number(((totalRecyclable / totalCollected) * 100).toFixed(1))
          : 0,
      completedCollections,
    },
    categoryBreakdown,
    monthlyRecycling: [...months.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-12)
      .map(([month, recyclable]) => ({
        month,
        recyclableWeight: recyclable / 100,
      })),
    recentRecords: recentRecords.slice(0, recentLimit),
  };
}

export function customerRecyclingFilter(customerId) {
  return {
    customerId: { $in: identifiers(customerId) },
    status: 'COMPLETED',
    paymentStatus: 'PAID',
  };
}

function privateResponse(res, data) {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data });
}

export async function getCustomerRecyclingImpact(req, res) {
  const customerFilter = customerRecyclingFilter(req.customerId);
  const requests = await mongoose.connection.db
    .collection('collectionRequests')
    .find(customerFilter, {
      projection: {
        requestNumber: 1,
        status: 1,
        paymentStatus: 1,
        statusHistory: 1,
        'categories.categoryName': 1,
        'categories.actualWeight': 1,
        'categories.recyclableWeight': 1,
        'categories.nonRecyclableWeight': 1,
        'categories.processingStatus': 1,
      },
    })
    .toArray();

  return privateResponse(res, buildCustomerImpact(requests));
}
