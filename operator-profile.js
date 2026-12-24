import mongoose from 'mongoose';
import { identifiers } from './customer-dashboard.js';
import { adminOperatorProfileSchema } from './admin-operators.js';

export const operatorProfileSchema = adminOperatorProfileSchema;
const projection = { isDemo: 1, name: 1, email: 1, image: 1, createdAt: 1, active: 1, banned: 1 };

function operatorProfileFilter(operatorId) {
  return { _id: { $in: identifiers(operatorId) }, role: 'operator', active: { $ne: false }, banned: { $ne: true } };
}

function result(res, user) {
  if (!user) return res.status(403).json({ success: false, message: 'Operator profile access is unavailable.' });
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data: {
    ...(user.isDemo === true ? { isDemo: true } : {}),
    id: String(user._id),
    name: typeof user.name === 'string' ? user.name : '',
    email: typeof user.email === 'string' ? user.email : '',
    image: typeof user.image === 'string' && user.image.trim() ? user.image : null,
    createdAt: user.createdAt instanceof Date && Number.isFinite(user.createdAt.getTime()) ? user.createdAt : null,
    status: user.banned === true ? 'BANNED' : user.active === false ? 'INACTIVE' : 'ACTIVE',
    phone: null,
    serviceArea: null,
  } });
}

function checkRequest(req, res) {
  if (Object.keys(req.query).length) {
    res.status(400).json({ success: false, message: 'Operator profile does not accept query parameters.' });
    return false;
  }
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({ success: false, message: 'Database unavailable.' });
    return false;
  }
  return true;
}

export async function getOperatorProfile(req, res) {
  if (!checkRequest(req, res)) return;
  const user = await mongoose.connection.db.collection('user').findOne(operatorProfileFilter(req.operatorId), { projection });
  return result(res, user);
}

export async function updateOperatorProfile(req, res) {
  if (!checkRequest(req, res)) return;
  const parsed = operatorProfileSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Enter a name between 2 and 100 characters. Only your full name can be updated.' });
  const user = await mongoose.connection.db.collection('user').findOneAndUpdate(
    operatorProfileFilter(req.operatorId),
    { $set: { name: parsed.data.name, updatedAt: new Date() } },
    { returnDocument: 'after', projection },
  );
  return result(res, user);
}
