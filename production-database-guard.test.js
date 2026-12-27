import assert from 'node:assert/strict';
import test from 'node:test';
import { assertProductionDatabaseConfiguration, databaseNameFromMongoUri } from './production-database-guard.js';

test('reads only the database name from a Mongo URI without connecting', () => {
  assert.equal(databaseNameFromMongoUri('mongodb://user@db.example/production?retryWrites=true'), 'production');
  assert.equal(databaseNameFromMongoUri('mongodb+srv://db.example/ecocycle_prod'), 'ecocycle_prod');
  assert.equal(databaseNameFromMongoUri('mongodb://db.example/'), null);
});

test('production accepts a dedicated database and rejects missing or demo databases', () => {
  assert.equal(assertProductionDatabaseConfiguration('production', 'mongodb://db.example/ecocycle_prod'), 'ecocycle_prod');
  for (const uri of [undefined, '', 'mongodb://db.example/', 'mongodb://db.example/test', 'mongodb://db.example/ecocycle_local_demo', 'mongodb://db.example/ecocycle_demo_qa']) {
    assert.throws(() => assertProductionDatabaseConfiguration('production', uri), /dedicated production database/);
  }
});

test('development remains usable with local and test databases', () => {
  assert.equal(assertProductionDatabaseConfiguration('development', 'mongodb://localhost/test'), null);
  assert.equal(assertProductionDatabaseConfiguration('development', undefined), null);
});
