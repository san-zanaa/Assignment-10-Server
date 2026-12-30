import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { temporaryMongoNetworkProbe } from './temporary-mongo-network-probe.js';

function successfulSocketFactory(authorized = true) {
  const sockets = [];
  const factory = () => {
    const socket = new EventEmitter();
    socket.authorized = authorized;
    socket.setTimeout = () => {};
    socket.destroy = () => { socket.destroyed = true; };
    sockets.push(socket);
    queueMicrotask(() => socket.emit(factory.eventName));
    return socket;
  };
  return { factory, sockets };
}

test('temporary probe reports DNS, TCP and validated TLS with no target identifiers', async () => {
  const net = successfulSocketFactory();
  net.factory.eventName = 'connect';
  const tls = successfulSocketFactory();
  tls.factory.eventName = 'secureConnect';
  const output = await temporaryMongoNetworkProbe(
    'mongodb://user:secret@host-one.invalid:27017,waste-host.invalid:27018/waste?replicaSet=private',
    {
      lookup: async () => [{ address: '192.0.2.4', family: 4 }],
      netConnect: net.factory,
      tlsConnect: tls.factory,
    },
  );

  assert.deepEqual(output.map(({ stage, success, tlsCertificateValidated }) => [stage, success, tlsCertificateValidated]), [
    ['dns', true, null], ['tcp', true, null], ['tls', true, true],
    ['dns', true, null], ['tcp', true, null], ['tls', true, true],
  ]);
  assert.ok([...net.sockets, ...tls.sockets].every((socket) => socket.destroyed));
  const serialized = JSON.stringify(output);
  for (const marker of ['host-one', 'waste-host', '192.0.2.4', 'user', 'secret', 'replicaSet', 'waste']) {
    assert.equal(serialized.includes(marker), false);
  }
});

test('temporary probe reports sanitized DNS failures and omits unexpected values', async () => {
  const output = await temporaryMongoNetworkProbe(
    'mongodb://credential-marker@secret-host.invalid/waste',
    { lookup: async () => { throw Object.assign(new Error('secret raw resolver message'), {
      name: 'private-error-class', code: 'secret-host-code', syscall: 'secret-host-syscall', errno: 'secret',
    }); } },
  );
  assert.deepEqual(output, [{
    stage: 'dns', success: false, errorClass: 'OtherError', errorCode: null,
    syscall: null, errno: null, tlsCertificateValidated: null,
  }]);
  assert.equal(JSON.stringify(output).includes('secret'), false);
});

test('temporary SRV probe bounds discovered targets and records SRV lookup failures safely', async () => {
  const failure = await temporaryMongoNetworkProbe('mongodb+srv://secret-host.invalid/waste', {
    resolveSrv: async () => { throw Object.assign(new Error('raw DNS text'), { code: 'ENOTFOUND', syscall: 'querySrv' }); },
  });
  assert.deepEqual(failure, [{
    stage: 'dns_srv', success: false, errorClass: 'Error', errorCode: 'ENOTFOUND',
    syscall: 'querySrv', errno: null, tlsCertificateValidated: null,
  }]);

  let lookups = 0;
  const net = successfulSocketFactory();
  net.factory.eventName = 'connect';
  const tls = successfulSocketFactory();
  tls.factory.eventName = 'secureConnect';
  await temporaryMongoNetworkProbe('mongodb+srv://secret-host.invalid/waste', {
    resolveSrv: async () => Array.from({ length: 8 }, (_, index) => ({ name: `internal-${index}.invalid`, port: 27017 })),
    lookup: async () => { lookups += 1; return [{ address: '192.0.2.5', family: 4 }]; },
    netConnect: net.factory,
    tlsConnect: tls.factory,
  });
  assert.equal(lookups, 3);
  assert.equal(net.sockets.length, 3);
  assert.equal(tls.sockets.length, 3);
});

test('temporary probe marks certificate validation false and rejects malformed configuration safely', async () => {
  const net = successfulSocketFactory();
  net.factory.eventName = 'connect';
  const tls = successfulSocketFactory(false);
  tls.factory.eventName = 'secureConnect';
  const output = await temporaryMongoNetworkProbe('mongodb://host.invalid/waste', {
    lookup: async () => [{ address: '192.0.2.6', family: 4 }],
    netConnect: net.factory,
    tlsConnect: tls.factory,
  });
  assert.equal(output[2].stage, 'tls');
  assert.equal(output[2].success, false);
  assert.equal(output[2].tlsCertificateValidated, false);

  const malformed = await temporaryMongoNetworkProbe('not a mongo uri');
  assert.deepEqual(malformed, [{
    stage: 'configuration', success: false, errorClass: 'OtherError', errorCode: null,
    syscall: null, errno: null, tlsCertificateValidated: null,
  }]);
});

test('TLS transport failure does not claim certificate validation failed', async () => {
  const net = successfulSocketFactory();
  net.factory.eventName = 'connect';
  let socket;
  const output = await temporaryMongoNetworkProbe('mongodb://host.invalid/waste', {
    lookup: async () => [{ address: '192.0.2.6', family: 4 }],
    netConnect: net.factory,
    tlsConnect: () => {
      socket = new EventEmitter();
      socket.setTimeout = () => {};
      socket.destroy = () => { socket.destroyed = true; };
      queueMicrotask(() => socket.emit('error', Object.assign(new Error('private'), {
        code: 'ECONNRESET', errno: 123456789,
      })));
      return socket;
    },
  });
  assert.equal(output[2].success, false);
  assert.equal(output[2].tlsCertificateValidated, null);
  assert.equal(output[2].errno, null);
  assert.equal(socket.destroyed, true);
});

test('probe refuses configurations with more explicit targets than its bound', async () => {
  const output = await temporaryMongoNetworkProbe('mongodb://a,b,c,d/waste');
  assert.equal(output[0].stage, 'configuration');
  assert.equal(output[0].success, false);
});
