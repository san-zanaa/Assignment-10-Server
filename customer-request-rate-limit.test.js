import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { createServer } from 'node:http';
import { createCustomerRequestRateLimiter } from './customer-request-rate-limit.js';

test('rate limits pickup creation by authenticated customer, regardless of request identifier', async (t) => {
  const app = express();
  let created = 0;
  app.use((req, _res, next) => {
    req.customerId = 'verified-customer-1';
    next();
  });
  app.post('/api/customer/requests', createCustomerRequestRateLimiter({ windowMs: 60_000, limit: 2 }), (_req, res) => {
    created += 1;
    res.status(201).json({ success: true });
  });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const first = await fetch(`${origin}/api/customer/requests?requestId=first`, { method: 'POST' });
  const second = await fetch(`${origin}/api/customer/requests?requestId=second`, { method: 'POST' });
  const third = await fetch(`${origin}/api/customer/requests?requestId=third`, { method: 'POST' });

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers.get('retry-after')) > 0);
  assert.match(third.headers.get('ratelimit') ?? '', /r=0/);
  assert.equal(created, 2);
});
