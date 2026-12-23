import { MongoClient, ObjectId } from 'mongodb';
import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';

// Load the backend's local configuration even when invoked from the frontend.
config({ path: fileURLToPath(new URL('.env', import.meta.url)), quiet: true });

class SeedError extends Error {}

async function seedAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  const name = (process.env.ADMIN_NAME || 'Administrator').trim();
  const requestedRole = (process.env.ADMIN_ROLE || 'ADMIN').trim().toUpperCase();
  const mongoUri = process.env.MONGODB_URI || process.env.MONGODB_URL;
  const origin = (process.env.BETTER_AUTH_URL || process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new SeedError('ADMIN_EMAIL must be a valid email address.');
  }
  if (requestedRole !== 'ADMIN') throw new SeedError('ADMIN_ROLE must be ADMIN.');
  if (!mongoUri) throw new SeedError('MONGODB_URI or MONGODB_URL is required.');

  const client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 8000 });
  let lock;
  try {
    await client.connect();
    const db = client.db();
    const users = db.collection('user');
    const existing = await users.findOne({ email }, { projection: { role: 1 } });
    if (existing) {
      if (existing.role !== 'admin') throw new SeedError('The configured email belongs to an account with another role. No changes were made.');
      console.log('Admin account already exists. No changes were made.');
      return;
    }
    if (password.length < 8 || password.length > 128) {
      throw new SeedError('ADMIN_PASSWORD must be between 8 and 128 characters.');
    }

    // Serialize initial setup so concurrent seeds cannot create two Admins.
    const setup = db.collection('systemSetup');
    await setup.insertOne({ _id: 'initial-admin', createdAt: new Date() });
    lock = setup;

    // Check again after acquiring the lock, including an account created by
    // another command while this one was waiting for the database.
    const target = await users.findOne({ email }, { projection: { role: 1 } });
    if (target) {
      if (target.role !== 'admin') throw new SeedError('The configured email belongs to an account with another role. No changes were made.');
      console.log('Admin account already exists. No changes were made.');
      return;
    }
    if (await users.findOne({ role: 'admin' }, { projection: { _id: 1 } })) {
      throw new SeedError('An Admin account already exists with a different email. Initial setup is one-time.');
    }

    // Better Auth owns registration and password hashing. Only the CLI can
    // promote the exact newly created customer in the configured database.
    const response = await fetch(`${origin}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ name, email, password }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new SeedError(`Better Auth sign-up failed (HTTP ${response.status}). Check the configured auth service.`);
    const created = await response.json();
    const id = created?.user?.id;
    if (typeof id !== 'string' || !id || created.user.email !== email) {
      throw new SeedError('Better Auth did not identify the newly created account.');
    }
    const ids = ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id];
    const credential = await db.collection('account').findOne(
      { userId: { $in: ids }, providerId: 'credential', password: { $type: 'string', $ne: '' } },
      { projection: { _id: 1 } }
    );
    if (!credential) throw new SeedError('The Better Auth credential was not found in the configured database.');
    const promoted = await users.updateOne(
      { _id: { $in: ids }, email, role: 'customer' },
      { $set: { role: 'admin', updatedAt: new Date() } }
    );
    if (promoted.modifiedCount !== 1) {
      throw new SeedError('The newly created customer could not be promoted safely.');
    }
    const verified = await users.findOne({ _id: { $in: ids }, email }, { projection: { role: 1 } });
    if (verified?.role !== 'admin') throw new SeedError('The Admin role could not be verified.');
    console.log('Admin seed complete.');
  } finally {
    try { if (lock) await lock.deleteOne({ _id: 'initial-admin' }); } finally { await client.close(); }
  }
}

try {
  await seedAdmin();
} catch (error) {
  const message = error instanceof SeedError
    ? error.message
    : error?.code === 11000
      ? 'Initial setup is already running or an account was created concurrently. Run the seed again to check.'
      : 'Database or authentication service operation failed. Check local configuration and availability.';
  console.error(`Admin seed failed: ${message}`);
  process.exitCode = 1;
}
