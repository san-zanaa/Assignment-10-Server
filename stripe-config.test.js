import assert from 'node:assert/strict';
import test from 'node:test';
import { stripeEnvironment } from './stripe-config.js';

test('production return origin defaults to and matches the validated client origin', () => {
  const config = { NODE_ENV: 'production', CLIENT_URL: 'https://app.example.test' };
  assert.equal(stripeEnvironment(config).frontendUrl, 'https://app.example.test');
  assert.equal(stripeEnvironment({ ...config, FRONTEND_URL: 'https://app.example.test/' }).frontendUrl, 'https://app.example.test');
  assert.throws(() => stripeEnvironment({ ...config, FRONTEND_URL: 'https://other.example.test' }), { code: 'STRIPE_RETURN_ORIGIN_MISMATCH' });
  for (const FRONTEND_URL of ['http://app.example.test', 'https://app.example.test/path', 'https://localhost', 'invalid']) {
    assert.throws(() => stripeEnvironment({ ...config, FRONTEND_URL }), { code: 'STRIPE_RETURN_ORIGIN_INVALID' });
  }
  assert.throws(() => stripeEnvironment({ NODE_ENV: 'production' }), { code: 'STRIPE_RETURN_ORIGIN_INVALID' });
});

test('local configuration and the test-only restriction remain intact', () => {
  assert.equal(stripeEnvironment({ NODE_ENV: 'development' }).frontendUrl, 'http://localhost:3000');
  assert.throws(() => stripeEnvironment({ NODE_ENV: 'production', CLIENT_URL: 'https://app.example.test', STRIPE_MODE: 'live' }), { code: 'STRIPE_LIVE_MODE_DISABLED' });
});
