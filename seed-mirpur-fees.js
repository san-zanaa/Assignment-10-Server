import './environment.js';
import { resolveMongoUri } from './production-database-guard.js';
import mongoose from 'mongoose';
import { nameKey } from './admin-categories.js';

const tariffs = [
  ['PET Plastic Bottles', 5, 'Empty PET plastic drink bottles.'],
  ['Hard Plastic', 6, 'Rigid plastic containers and household plastic items.'],
  ['Mixed Plastic', 8, 'Mixed plastic packaging and low-grade plastic items.'],
  ['Paper / Newspaper', 4, 'Used paper, newspapers and printed sheets.'],
  ['Cardboard', 5, 'Cardboard boxes and cartons.'],
  ['Iron / Steel', 3, 'Iron and steel household scrap.'],
  ['Aluminium', 5, 'Aluminium cans and household scrap.'],
  ['Glass', 6, 'Glass bottles and jars.'],
  ['Organic Waste', 4, 'Food scraps and other organic household waste.'],
  ['Mixed Household Waste', 8, 'Mixed general household waste.'],
];

async function seed(db) {
  const scope = { isDemo: { $ne: true } };
  const areas = await db.collection('serviceAreas').find({
    ...scope, name: 'Mirpur', kind: { $nin: ['city', 'zone'] },
  }).limit(2).toArray();
  if (areas.length !== 1) throw new Error('Expected one Mirpur service area.');
  const serviceAreaId = String(areas[0]._id);
  const categories = db.collection('categories');
  const existing = await categories.find(scope).toArray();
  const now = new Date();
  const operations = [];
  for (const [name, pricePerKg, description] of tariffs) {
    const tariffKey = 'mirpur:' + nameKey(name, false);
    if (existing.some(item => item.tariffKey === tariffKey)) continue;
    if (existing.some(item => nameKey(item.name, false) === nameKey(name, false)))
      throw new Error('Existing category requires review: ' + name);
    operations.push({ updateOne: {
      filter: { tariffKey, isDemo: false },
      update: { $setOnInsert: {
        serviceAreaId, name, nameKey: nameKey(name, false), description, pricePerKg,
        active: false, createdAt: now, updatedAt: now,
      } },
      upsert: true,
    } });
  }
  const result = operations.length ? await categories.bulkWrite(operations) : null;
  const created = result?.upsertedCount ?? 0;
  return { created, preserved: tariffs.length - created };
}

try {
  await mongoose.connect(resolveMongoUri(process.env), { serverSelectionTimeoutMS: 10000 });
  console.log('Mirpur collection fees:', await seed(mongoose.connection.db));
} catch (error) {
  console.error('Collection fee seed failed:', error.name, error.code ?? '');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
