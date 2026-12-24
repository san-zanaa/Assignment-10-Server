import './environment.js';
import mongoose from 'mongoose';
import { seedMirpurBuybackRates } from './buyback-rates.js';

try {
  await mongoose.connect(process.env.MONGODB_URI || process.env.MONGODB_URL, { serverSelectionTimeoutMS: 10000 });
  console.log('Mirpur buyback rates:', await seedMirpurBuybackRates(mongoose.connection.db));
} catch (error) {
  console.error('Buyback seed failed:', error.name, error.code ?? '');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
