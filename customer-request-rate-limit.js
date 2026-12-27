import { rateLimit } from 'express-rate-limit';

export function createCustomerRequestRateLimiter(options = {}) {
  return rateLimit({
    windowMs: options.windowMs ?? 15 * 60_000,
    limit: options.limit ?? 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => `customer:${String(req.customerId)}`,
    message: { success: false, message: 'Too many pickup requests. Wait before trying again.' },
  });
}
