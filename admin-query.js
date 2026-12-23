import { z } from 'zod';

// Optional date fields from HTML filters may be omitted or submitted empty.
// Non-empty values still need to pass ISO calendar date validation.
export const optionalDateQuery = z.preprocess(
  (value) => value === '' ? undefined : value,
  z.iso.date().optional()
);
