import './environment.js';
import { resolveMongoUri } from './production-database-guard.js';
import mongoose from 'mongoose';
import { proposedBangladeshServiceAreas } from './bangladesh-service-area-data.js';
import { seedServiceAreas } from './admin-service-areas.js';

try {
  const uri = resolveMongoUri(process.env);
  if (!uri) throw new Error('Configure the backend MongoDB connection.');
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  console.log('Bangladesh service areas:', await seedServiceAreas(proposedBangladeshServiceAreas()));
} catch (error) {
  console.error('Bangladesh service area seed failed:', error.name, error.code ?? '');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
