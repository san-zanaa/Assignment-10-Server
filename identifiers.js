import mongoose from 'mongoose';

export function identifiers(value) {
  return mongoose.isObjectIdOrHexString(value)
    ? [value, new mongoose.Types.ObjectId(value)]
    : [value];
}
