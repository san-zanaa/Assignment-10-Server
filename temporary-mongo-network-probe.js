import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';

// TEMPORARY: remove this probe after the Atlas connectivity incident is diagnosed.
const MAX_TARGETS = 3;
const TIMEOUT_MS = 2500;
const SAFE_ERROR_NAMES = new Set([
  'Error', 'MongoNetworkError', 'MongoNetworkTimeoutError', 'SystemError', 'TimeoutError',
]);
const SAFE_CODES = new Set([
  'EAI_AGAIN', 'EAI_FAIL', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH',
  'ENETUNREACH', 'ENODATA', 'ENOTFOUND', 'ESERVFAIL', 'ETIMEDOUT', 'EPIPE',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_HANDSHAKE_TIMEOUT', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);
const SAFE_SYSCALLS = new Set(['connect', 'getaddrinfo', 'lookup', 'querySrv', 'socket']);
const SAFE_ERRNOS = new Set([...SAFE_CODES].flatMap((code) => {
  const value = os.constants.errno[code];
  return Number.isSafeInteger(value) ? [value, -value] : [];
}));
const CERTIFICATE_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

function readProperty(value, key) {
  try { return value?.[key]; } catch { return undefined; }
}

function safeError(error) {
  const name = readProperty(error, 'name');
  const code = readProperty(error, 'code');
  const syscall = readProperty(error, 'syscall');
  const errno = readProperty(error, 'errno');
  return {
    errorClass: typeof name === 'string' && SAFE_ERROR_NAMES.has(name) ? name : 'OtherError',
    errorCode: typeof code === 'string' && SAFE_CODES.has(code)
      ? code
      : null,
    syscall: typeof syscall === 'string' && SAFE_SYSCALLS.has(syscall) ? syscall : null,
    errno: SAFE_ERRNOS.has(errno) ? errno : null,
  };
}

function stageResult(stage, error, extra = {}) {
  return {
    stage,
    success: !error,
    ...safeError(error),
    tlsCertificateValidated: stage === 'tls' && !error ? true : null,
    ...extra,
  };
}

function parseSeeds(uri) {
  if (typeof uri !== 'string') return null;
  const match = /^mongodb(\+srv)?:\/\/([^/?#]+)\//i.exec(uri);
  if (!match) return null;
  const authority = match[2];
  const at = authority.lastIndexOf('@');
  const hostPart = at >= 0 ? authority.slice(at + 1) : authority;
  if (!hostPart || (match[1] && hostPart.includes(','))) return null;
  const entries = hostPart.split(',');
  if (entries.length > MAX_TARGETS) return null;
  const hosts = entries.map((entry) => {
    if (entry.startsWith('[')) {
      const close = entry.indexOf(']');
      return close > 0 ? { host: entry.slice(1, close), port: Number(entry.slice(close + 2)) || 27017 } : null;
    }
    const colon = entry.lastIndexOf(':');
    const hasPort = colon > -1 && /^\d+$/.test(entry.slice(colon + 1));
    return { host: hasPort ? entry.slice(0, colon) : entry, port: hasPort ? Number(entry.slice(colon + 1)) : 27017 };
  });
  if (hosts.some((item) => !item?.host || item.port < 1 || item.port > 65535)) return null;
  return { srv: Boolean(match[1]), hosts };
}

function withTimeout(promise, ms, onTimeout) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(onTimeout()), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function connectSocket(socketFactory, options, eventName) {
  return new Promise((resolve, reject) => {
    const socket = socketFactory(options);
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener(eventName, onSuccess);
      socket.removeListener('error', onError);
      socket.removeListener('timeout', onTimeout);
      socket.setTimeout(0);
    };
    const onSuccess = () => { cleanup(); resolve(socket); };
    const onError = (error) => { cleanup(); socket.destroy(); reject(error); };
    const onTimeout = () => {
      const error = Object.assign(new Error('probe timeout'), { code: 'ETIMEDOUT', syscall: 'connect' });
      cleanup(); socket.destroy(); reject(error);
    };
    socket.once(eventName, onSuccess);
    socket.once('error', onError);
    socket.once('timeout', onTimeout);
    socket.setTimeout(TIMEOUT_MS);
    timer = setTimeout(onTimeout, TIMEOUT_MS);
  });
}

async function probeTarget(target, adapters) {
  let addresses;
  try {
    addresses = await withTimeout(adapters.lookup(target.host, { all: true, verbatim: true }), TIMEOUT_MS,
      () => Object.assign(new Error('probe timeout'), { code: 'ETIMEDOUT', syscall: 'getaddrinfo' }));
    if (!Array.isArray(addresses) || addresses.length === 0) throw Object.assign(new Error('no addresses'), { code: 'ENOTFOUND' });
  } catch (error) {
    return [stageResult('dns', error)];
  }
  const dnsResult = stageResult('dns', null);
  const address = addresses[0];
  try {
    const tcp = await connectSocket(adapters.netConnect, { host: address.address, port: target.port }, 'connect');
    tcp.destroy();
  } catch (error) {
    return [dnsResult, stageResult('tcp', error)];
  }
  try {
    const socket = await connectSocket(adapters.tlsConnect, {
      host: address.address,
      port: target.port,
      servername: net.isIP(target.host) ? undefined : target.host,
      rejectUnauthorized: true,
    }, 'secureConnect');
    const validated = socket.authorized === true;
    socket.destroy();
    return [dnsResult, stageResult('tcp', null), stageResult('tls', validated ? null : new Error('certificate not authorized'), { tlsCertificateValidated: validated })];
  } catch (error) {
    const certificateFailed = CERTIFICATE_CODES.has(readProperty(error, 'code'));
    return [dnsResult, stageResult('tcp', null), stageResult('tls', error, { tlsCertificateValidated: certificateFailed ? false : null })];
  }
}

export async function temporaryMongoNetworkProbe(uri, overrides = {}) {
  const adapters = {
    lookup: overrides.lookup ?? dns.lookup,
    resolveSrv: overrides.resolveSrv ?? dns.resolveSrv,
    netConnect: overrides.netConnect ?? net.connect,
    tlsConnect: overrides.tlsConnect ?? tls.connect,
  };
  const parsed = parseSeeds(uri);
  if (!parsed) return [{ stage: 'configuration', success: false, ...safeError(null), tlsCertificateValidated: null }];
  let targets = parsed.hosts;
  if (parsed.srv) {
    try {
      const records = await withTimeout(adapters.resolveSrv(`_mongodb._tcp.${parsed.hosts[0].host}`), TIMEOUT_MS,
        () => Object.assign(new Error('probe timeout'), { code: 'ETIMEDOUT', syscall: 'querySrv' }));
      targets = records.slice(0, MAX_TARGETS).map((record) => ({ host: record.name, port: record.port }));
      if (!targets.length) throw Object.assign(new Error('no SRV records'), { code: 'ENODATA', syscall: 'querySrv' });
    } catch (error) {
      return [stageResult('dns_srv', error)];
    }
  }
  const results = await Promise.all(targets.slice(0, MAX_TARGETS).map((target) => probeTarget(target, adapters)));
  return results.flat();
}
