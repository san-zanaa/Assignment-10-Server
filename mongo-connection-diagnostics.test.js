import assert from 'node:assert/strict';
import test from 'node:test';
import { mongoConnectionDiagnostics } from './mongo-connection-diagnostics.js';

test('Mongo diagnostics include safe error and topology fields without addresses or messages', () => {
  const secretMarker = 'uri-user-password-host-address-marker';
  const cause = Object.assign(new Error(`raw cause message ${secretMarker}`), {
    name: 'MongoNetworkTimeoutError',
    code: 'ETIMEDOUT',
  });
  const serverError = Object.assign(new Error(`raw server message ${secretMarker}`), {
    name: 'MongoNetworkTimeoutError',
    code: 'ETIMEDOUT',
  });
  const error = Object.assign(new Error(`raw selection message ${secretMarker}`), {
    name: 'MongooseServerSelectionError',
    code: 'ETIMEDOUT',
    syscall: 'connect',
    errno: -110,
    cause,
    reason: {
      type: 'ReplicaSetNoPrimary',
      message: `raw topology message ${secretMarker}`,
      servers: new Map([
        ['db-member-address-marker:27017', { type: 'Unknown', error: serverError }],
      ]),
    },
  });

  const diagnostic = mongoConnectionDiagnostics(error, true);
  const output = JSON.stringify(diagnostic);

  assert.deepEqual(diagnostic, {
    nodeVersion: process.version,
    errorName: 'MongooseServerSelectionError',
    errorCode: 'ETIMEDOUT',
    syscall: 'connect',
    errno: -110,
    causeName: 'MongoNetworkTimeoutError',
    causeCode: 'ETIMEDOUT',
    topologyType: 'ReplicaSetNoPrimary',
    servers: [{ type: 'Unknown', errorName: 'MongoNetworkTimeoutError', errorCode: 'ETIMEDOUT' }],
    connectionEverSucceeded: true,
  });
  assert.equal(output.includes(secretMarker), false);
  assert.equal(output.includes('db-member-address-marker'), false);
  assert.equal(output.includes('raw selection message'), false);
  assert.equal(output.includes('raw topology message'), false);
});

test('Mongo diagnostics replace unsafe names and omit unsafe codes', () => {
  const diagnostic = mongoConnectionDiagnostics({
    name: 'sensitive-host-marker.example',
    code: 'PRIVATEHOST',
    syscall: 'private-host-marker',
    cause: { name: 'credential-marker', code: 'password-value' },
    reason: {
      type: 'topology-secret-marker',
      servers: new Map([
        ['member-address-marker', {
          type: 'member-host-marker',
          error: { name: 'raw-message-marker', code: 'member-secret-marker' },
        }],
      ]),
    },
  }, false);
  const output = JSON.stringify(diagnostic);

  assert.equal(diagnostic.errorName, 'OtherError');
  assert.equal(diagnostic.errorCode, null);
  assert.equal(diagnostic.syscall, null);
  assert.equal(diagnostic.causeName, 'OtherError');
  assert.equal(diagnostic.causeCode, null);
  assert.equal(diagnostic.topologyType, 'Unknown');
  assert.deepEqual(diagnostic.servers, [{ type: 'Unknown', errorName: 'OtherError', errorCode: null }]);
  assert.equal(diagnostic.connectionEverSucceeded, false);
  for (const marker of [
    'sensitive-host-marker',
    'PRIVATEHOST',
    'private-host-marker',
    'credential-marker',
    'password-value',
    'topology-secret-marker',
    'member-address-marker',
    'member-host-marker',
    'member-secret-marker',
    'raw-message-marker',
  ]) {
    assert.equal(output.includes(marker), false);
  }
});
