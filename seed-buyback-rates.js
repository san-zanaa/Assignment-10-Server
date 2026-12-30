import './environment.js';
import { resolveMongoUri } from './production-database-guard.js';
import mongoose from 'mongoose';
import { seedMirpurBuybackRates } from './buyback-rates.js';

try {
  await mongoose.connect(resolveMongoUri(process.env), { serverSelectionTimeoutMS: 10000 });
  console.log('Mirpur buyback rates:', await seedMirpurBuybackRates(mongoose.connection.db));
} catch (error) {
  console.error('Buyback seed failed:', error.name, error.code ?? '');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
