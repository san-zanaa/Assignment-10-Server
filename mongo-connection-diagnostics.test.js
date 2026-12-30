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
  serverError.cause = Object.assign(new Error(`raw socket message ${secretMarker}`), {
    code: 'ETIMEDOUT',
    syscall: 'connect',
    errno: -110,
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
    errorCodeName: null,
    syscall: 'connect',
    errno: -110,
    causeName: 'MongoNetworkTimeoutError',
    causeCode: 'ETIMEDOUT',
    causes: [{
      errorName: 'MongoNetworkTimeoutError',
      errorCode: 'ETIMEDOUT',
      errorSyscall: null,
      errorErrno: null,
    }],
    topologyType: 'ReplicaSetNoPrimary',
    failureCategory: 'tcp_network',
    servers: [{
      type: 'Unknown',
      errorName: 'MongoNetworkTimeoutError',
      errorCode: 'ETIMEDOUT',
      errorSyscall: null,
      errorErrno: null,
      causes: [{
        errorName: 'Error',
        errorCode: 'ETIMEDOUT',
        errorSyscall: 'connect',
        errorErrno: -110,
      }],
      failureCategory: 'tcp_network',
    }],
    connectionEverSucceeded: true,
  });
  assert.equal(output.includes(secretMarker), false);
  assert.equal(output.includes('db-member-address-marker'), false);
  assert.equal(output.includes('raw selection message'), false);
  assert.equal(output.includes('raw topology message'), false);
  assert.equal(output.includes('raw socket message'), false);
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
          error: {
            name: 'raw-message-marker',
            code: 'member-secret-marker',
            syscall: 'member-address-marker',
            cause: { name: 'cause-secret-marker', code: 'cause-secret-marker' },
          },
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
  assert.equal(diagnostic.failureCategory, 'unknown');
  assert.deepEqual(diagnostic.servers, [{
    type: 'Unknown',
    errorName: 'OtherError',
    errorCode: null,
    errorSyscall: null,
    errorErrno: null,
    causes: [{
      errorName: 'OtherError',
      errorCode: null,
      errorSyscall: null,
      errorErrno: null,
    }],
    failureCategory: 'unknown',
  }]);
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
    'cause-secret-marker',
  ]) {
    assert.equal(output.includes(marker), false);
  }
});

function serverSelectionError(topologyType, serverError) {
  return {
    name: 'MongoServerSelectionError',
    reason: {
      type: topologyType,
      servers: new Map([
        ['member-address-marker', { type: 'Unknown', error: serverError }],
      ]),
    },
  };
}

test('Mongo diagnostics classify DNS, TCP, TLS and authentication causes safely', () => {
  const cases = [
    [
      Object.assign(new Error('private DNS message'), {
        name: 'MongoNetworkError',
        cause: Object.assign(new Error('private resolver message'), { code: 'ENOTFOUND', syscall: 'getaddrinfo' }),
      }),
      'dns_resolution',
      'ENOTFOUND',
    ],
    [
      Object.assign(new Error('private network message'), {
        name: 'MongoNetworkTimeoutError',
        cause: Object.assign(new Error('private socket message'), { code: 'ETIMEDOUT', syscall: 'connect' }),
      }),
      'tcp_network',
      'ETIMEDOUT',
    ],
    [
      Object.assign(new Error('private TLS message'), {
        name: 'MongoNetworkError',
        cause: Object.assign(new Error('private certificate message'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }),
      }),
      'tls_ssl',
      'ERR_TLS_CERT_ALTNAME_INVALID',
    ],
    [
      Object.assign(new Error('private authentication message'), {
        name: 'MongoServerError',
        code: 18,
        codeName: 'AuthenticationFailed',
      }),
      'authentication',
      18,
    ],
  ];

  for (const [serverError, failureCategory, errorCode] of cases) {
    const diagnostic = mongoConnectionDiagnostics(serverSelectionError('ReplicaSetNoPrimary', serverError), false);
    assert.equal(diagnostic.failureCategory, failureCategory);
    assert.equal(diagnostic.servers[0].failureCategory, failureCategory);
    assert.equal(
      diagnostic.servers[0].errorCode ?? diagnostic.servers[0].causes[0]?.errorCode,
      errorCode,
    );
  }
});

test('Mongo diagnostics distinguish replica-set discovery from generic server selection', () => {
  const noPrimary = mongoConnectionDiagnostics(serverSelectionError('ReplicaSetNoPrimary', null), false);
  const unknownTopology = mongoConnectionDiagnostics(serverSelectionError('Unknown', null), false);

  assert.equal(noPrimary.failureCategory, 'replica_set_discovery');
  assert.equal(unknownTopology.failureCategory, 'server_selection');
  assert.equal(noPrimary.servers[0].failureCategory, 'unknown');
});
