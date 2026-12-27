import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveClientOrigin } from './security-config.js';

test('development keeps the local client origin as the safe default', () => {
  assert.equal(resolveClientOrigin(undefined, 'development'), 'http://localhost:3000');
});

test('production requires an explicit HTTPS origin', () => {
  assert.throws(() => resolveClientOrigin(undefined, 'production'), /CLIENT_URL must be configured/);
  assert.throws(() => resolveClientOrigin('http://localhost:3000', 'production'), /must use HTTPS/);
  assert.throws(() => resolveClientOrigin('https://app.localhost', 'production'), /must use HTTPS/);
  assert.throws(() => resolveClientOrigin('https://[::1]', 'production'), /must use HTTPS/);
  assert.throws(() => resolveClientOrigin('https://0.0.0.0', 'production'), /must use HTTPS/);
  assert.equal(resolveClientOrigin('https://ecocycle.example', 'production'), 'https://ecocycle.example');
});

test('client origin rejects paths, credentials, and invalid schemes', () => {
  assert.throws(() => resolveClientOrigin('https://user:pass@ecocycle.example', 'development'), /without credentials/);
  assert.throws(() => resolveClientOrigin('https://ecocycle.example/app', 'development'), /without credentials/);
  assert.throws(() => resolveClientOrigin('javascript:alert(1)', 'development'), /absolute HTTP\(S\) origin/);
});
