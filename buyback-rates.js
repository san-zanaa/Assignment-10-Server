import mongoose from 'mongoose';
import { z } from 'zod';

const materials = [
  ['pet-bottles', 'PET Plastic Bottles', 25],
  ['hard-plastic', 'Hard Plastic', 15],
  ['mixed-plastic', 'Mixed / Low-grade Plastic', 8],
  ['newspaper', 'Newspaper', 25],
  ['books', 'Books & Notebooks', 15],
  ['cardboard', 'Cardboard / Carton', 10],
  ['iron-steel', 'Iron / Steel', 40],
  ['aluminium', 'Aluminium', 250],
  ['copper', 'Copper', 1000],
  ['glass-bottles', 'Glass Bottles', 10],
];

export async function seedMirpurBuybackRates(db) {
  const areas = await db.collection('serviceAreas').find({
    isDemo: { $ne: true }, name: 'Mirpur', kind: { $nin: ['city', 'zone'] },
  }).limit(2).toArray();
  if (areas.length !== 1) throw new Error('Expected one live Mirpur service area.');
  const serviceAreaId = areas[0]._id;
  const rates = db.collection('buybackRates');
  await rates.createIndex({ serviceAreaId: 1, materialKey: 1 }, { unique: true });
  const at = new Date();
  const result = await rates.bulkWrite(materials.map(([materialKey, material, ratePerKg]) => ({
    updateOne: {
      filter: { serviceAreaId, materialKey, isDemo: false },
      update: { $setOnInsert: {
        material, currency: 'BDT', source: 'Bangladesh market estimate',
        revision: 1, ratePerKg, status: 'PROPOSED',
        history: [{ revision: 1, ratePerKg, status: 'PROPOSED', at }],
      } },
      upsert: true,
    },
  })));
  return { created: result.upsertedCount, preserved: result.matchedCount };
}

const revision = z.number().int().positive();
const change = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('propose'), revision,
    ratePerKg: z.number().positive().max(100000).refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001),
  }).strict(),
  z.object({ action: z.literal('confirm'), revision }).strict(),
]);

function response(res, data) {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data });
}

export async function listBuybackRates(req, res) {
  if (req.dataScope.isDemo === true) return response(res, []);
  const db = mongoose.connection.db;
  const records = await db.collection('buybackRates').find({ isDemo: false })
    .sort({ material: 1 }).toArray();
  const areas = await db.collection('serviceAreas').find({
    _id: { $in: records.map(record => record.serviceAreaId) }, isDemo: { $ne: true },
  }, { projection: { name: 1 } }).toArray();
  const names = new Map(areas.map(area => [String(area._id), area.name]));
  return response(res, records.map(record => ({
    id: String(record._id), material: record.material, area: names.get(String(record.serviceAreaId)),
    revision: record.revision, ratePerKg: record.ratePerKg, status: record.status,
    history: record.history.map(({ revision, ratePerKg, status, at }) => ({ revision, ratePerKg, status, at })),
  })));
}

export async function updateBuybackRate(req, res) {
  if (req.dataScope.isDemo === true) return res.status(403).json({ success: false, message: 'Switch to live data to manage buyback rates.' });
  const parsed = change.safeParse(req.body);
  if (!parsed.success || !mongoose.isObjectIdOrHexString(req.params.id))
    return res.status(400).json({ success: false, message: 'Check the rate and revision.' });
  const { action, revision } = parsed.data;
  const rates = mongoose.connection.db.collection('buybackRates');
  const filter = { _id: new mongoose.Types.ObjectId(req.params.id), isDemo: false, revision };
  const confirming = action === 'confirm';
  if (confirming) filter.status = 'PROPOSED';
  const current = await rates.findOne(filter);
  if (!current) return res.status(409).json({ success: false, message: 'The rate has changed. Refresh and review it again.' });
  const next = {
    revision: revision + 1,
    ratePerKg: confirming ? current.ratePerKg : parsed.data.ratePerKg,
    status: confirming ? 'CONFIRMED' : 'PROPOSED',
  };
  // A revision and its history entry commit together, including on concurrent edits.
  const result = await rates.updateOne(filter, {
    $set: next,
    $push: { history: { ...next, at: new Date(), adminId: req.adminId } },
  });
  if (!result.modifiedCount) return res.status(409).json({ success: false, message: 'The rate has changed. Refresh and review it again.' });
  return response(res, next);
}
