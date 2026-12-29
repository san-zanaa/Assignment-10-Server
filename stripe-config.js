import Stripe from 'stripe';
import { resolveClientOrigin } from './security-config.js';

export class StripeConfigurationError extends Error {
  constructor(message, code = 'STRIPE_NOT_CONFIGURED') {
    super(message);
    this.name = 'StripeConfigurationError';
    this.code = code;
  }
}

export function stripeEnvironment(env = process.env) {
  const mode = env.STRIPE_MODE?.trim() || 'test';
  const secretKey = env.STRIPE_SECRET_KEY?.trim() || '';
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() || '';
  let frontendUrl = (env.FRONTEND_URL || env.CLIENT_URL || 'http://localhost:3000').trim().replace(/\/+$/, '');
  const backendUrl = (env.BACKEND_URL || `http://localhost:${env.PORT || 5000}`).trim().replace(/\/+$/, '');

  if (env.NODE_ENV === 'production') {
    let clientOrigin;
    let returnOrigin;
    try {
      clientOrigin = resolveClientOrigin(env.CLIENT_URL, 'production');
      returnOrigin = resolveClientOrigin(frontendUrl, 'production');
    } catch {
      throw new StripeConfigurationError('CLIENT_URL and FRONTEND_URL must be valid HTTPS origins in production.', 'STRIPE_RETURN_ORIGIN_INVALID');
    }
    if (clientOrigin !== returnOrigin) {
      throw new StripeConfigurationError('FRONTEND_URL must match CLIENT_URL in production.', 'STRIPE_RETURN_ORIGIN_MISMATCH');
    }
    frontendUrl = clientOrigin;
  }

  if (mode !== 'test') {
    throw new StripeConfigurationError('Stripe live mode is disabled. Set STRIPE_MODE=test.', 'STRIPE_LIVE_MODE_DISABLED');
  }
  if (secretKey && !secretKey.startsWith('sk_test_')) {
    throw new StripeConfigurationError('Only a Stripe test secret key is accepted.', 'STRIPE_TEST_KEY_REQUIRED');
  }
  if (webhookSecret && !webhookSecret.startsWith('whsec_')) {
    throw new StripeConfigurationError('Stripe webhook signing secret is invalid.', 'STRIPE_WEBHOOK_SECRET_INVALID');
  }

  return {
    mode,
    secretKey,
    webhookSecret,
    frontendUrl,
    backendUrl,
    checkoutAvailable: Boolean(secretKey && webhookSecret),
    webhookAvailable: Boolean(secretKey && webhookSecret),
  };
}

export function stripeStartupStatus(env = process.env) {
  const config = stripeEnvironment(env);
  return {
    mode: config.mode,
    checkoutAvailable: config.checkoutAvailable,
    webhookAvailable: config.webhookAvailable,
    missing: [
      ...(!config.secretKey ? ['STRIPE_SECRET_KEY'] : []),
      ...(!config.webhookSecret ? ['STRIPE_WEBHOOK_SECRET'] : []),
    ],
  };
}

export function createStripeClient(env = process.env) {
  const config = stripeEnvironment(env);
  if (!config.secretKey) {
    throw new StripeConfigurationError('Stripe test Checkout is not configured.', 'STRIPE_NOT_CONFIGURED');
  }
  return new Stripe(config.secretKey, { maxNetworkRetries: 2 });
}
