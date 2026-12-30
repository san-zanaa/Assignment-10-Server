import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertProductionDatabaseConfiguration,
  databaseNameFromMongoUri,
  isAllowedLocalReadOnlyRequest,
  resolveMongoUri,
} from './production-database-guard.js';

test('reads only the database name from a Mongo URI without connecting', () => {
  assert.equal(databaseNameFromMongoUri('mongodb://user%40name:p%2Fss%3Aword@db.example/production?authSource=admin'), 'production');
  assert.equal(databaseNameFromMongoUri('mongodb+srv://db.example/ecocycle_prod'), 'ecocycle_prod');
  assert.equal(databaseNameFromMongoUri('mongodb://db-a.example,db-b.example/ecocycle_prod'), 'ecocycle_prod');
  assert.equal(databaseNameFromMongoUri('mongodb://db.example/'), null);
});

test('production accepts only an explicit /waste path', () => {
  for (const uri of [
    'mongodb://db.example:27017/waste',
    'mongodb://db-a.example,db-b.example/waste?authSource=admin',
    'mongodb+srv://user:p%40ss@cluster.example/waste?retryWrites=true&w=majority',
  ]) {
    assert.equal(assertProductionDatabaseConfiguration('production', uri), 'waste');
  }
});

test('production rejects missing, malformed, test and demo paths', () => {
  for (const uri of [
    undefined, '', 'mongodb://db.example', 'mongodb://db.example/',
    'mongodb+srv://cluster.example/?authSource=waste',
    'mongodb://db.example/waste/extra', 'mongodb://db.example/waste%2Ftest',
    'mongodb://db.example/test', 'mongodb://db.example/%74est',
    'mongodb://db.example/waste-collect', 'mongodb://db.example/ecocycle_prod',
    'mongodb://db.example/other', 'mongodb://db.example/WASTE',
    'mongodb://db.example/ecocycle_local_demo', 'mongodb://db.example/ecocycle_demo_qa',
    'mongodb://db.example/ECOCYCLE_E2E_42', 'mongodb://db.example/ecocycle_requests_test_1',
    'mongodb://db.example/ecocycle%5Fdemo', 'mongodb://user%ZZ:pass@db.example/prod',
    'mongodb+srv://db-a.example,db-b.example/waste', 'https://db.example/waste',
  ]) {
    assert.throws(() => assertProductionDatabaseConfiguration('production', uri), /must select the waste database/);
  }
});

test('production resolves the same URI for validation and connection without leaking conflicts', () => {
  const uri = 'mongodb+srv://cluster.example/waste';
  const env = { NODE_ENV: 'production', MONGODB_URI: uri };
  assert.equal(resolveMongoUri(env), uri);
  assert.equal(resolveMongoUri({ NODE_ENV: 'production', MONGODB_URL: uri }), uri);
  assert.equal(resolveMongoUri({ ...env, MONGODB_URL: uri }), uri);
  assert.throws(
    () => resolveMongoUri({ ...env, MONGODB_URL: 'mongodb://other.example/waste' }),
    { message: 'MONGODB_URI and MONGODB_URL must match when both are configured.' },
  );
  assert.throws(() => resolveMongoUri({ NODE_ENV: 'production' }), /must select the waste database/);
});

test('development remains usable with local and test databases', () => {
  assert.equal(assertProductionDatabaseConfiguration('development', 'mongodb://localhost/test'), null);
  assert.equal(assertProductionDatabaseConfiguration('development', undefined), null);
  assert.equal(resolveMongoUri({ NODE_ENV: 'test', MONGODB_URI: 'mongodb://db.example/ecocycle_e2e_example' }), 'mongodb://db.example/ecocycle_e2e_example');
});

test('local test database allows only pickup estimation and authenticated request creation writes', () => {
  assert.equal(isAllowedLocalReadOnlyRequest('POST', '/api/customer/pickup-options/estimate'), true);
  assert.equal(isAllowedLocalReadOnlyRequest('POST', '/api/customer/requests'), true);
  for (const [method, path] of [
    ['POST', '/api/admin/categories'],
    ['POST', '/api/operator/requests/123/collect'],
    ['POST', '/api/customer/requests/123/cancel'],
    ['PATCH', '/api/customer/requests'],
    ['POST', '/api/customer/requests/'],
  ]) assert.equal(isAllowedLocalReadOnlyRequest(method, path), false);
  assert.equal(isAllowedLocalReadOnlyRequest('GET', '/api/admin/requests'), true);
});
