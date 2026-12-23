import { maxWeight } from './pickup-requests.js';

export const maximumWeightKg = maxWeight;

export function toHundredths(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maximumWeightKg)
    return null;
  const hundredths = Math.round(value * 100);
  return Math.abs(hundredths / 100 - value) < 1e-8 ? hundredths : null;
}

export function validWeight(value) {
  return toHundredths(value) !== null;
}

export function balanced(category) {
  const actual = toHundredths(category?.actualWeight);
  const recyclable = toHundredths(category?.recyclableWeight);
  const nonRecyclable = toHundredths(category?.nonRecyclableWeight);
  return ['PENDING', 'PROCESSED'].includes(category?.processingStatus) &&
    actual !== null && recyclable !== null && nonRecyclable !== null && recyclable + nonRecyclable === actual;
}
