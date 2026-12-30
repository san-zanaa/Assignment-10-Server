const safeErrorNames = new Set([
  'Error',
  'MongoClientClosedError',
  'MongoCompatibilityError',
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoNotConnectedError',
  'MongoParseError',
  'MongoPoolClearedError',
  'MongoRuntimeError',
  'MongoServerError',
  'MongoServerSelectionError',
  'MongoTimeoutError',
  'MongoTopologyClosedError',
  'MongooseError',
  'MongooseServerSelectionError',
  'TypeError',
]);

const safeTopologyTypes = new Set([
  'LoadBalanced',
  'ReplicaSetNoPrimary',
  'ReplicaSetWithPrimary',
  'Sharded',
  'Single',
  'Unknown',
]);

const safeServerTypes = new Set([
  'LoadBalancer',
  'Mongos',
  'PossiblePrimary',
  'RSArbiter',
  'RSGhost',
  'RSOther',
  'RSPrimary',
  'RSSecondary',
  'Standalone',
  'Unknown',
]);

const safeErrorCodes = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ERR_SSL_CERTIFICATE_VERIFY_FAILED',
  'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ETIMEDOUT',
]);

const safeSyscalls = new Set([
  'connect',
  'getaddrinfo',
  'lookup',
  'open',
  'querySrv',
  'queryTxt',
  'read',
  'recv',
  'send',
  'socket',
  'uv_getaddrinfo',
  'uv_tcp_connect',
  'write',
]);

function readProperty(value, property) {
  try {
    return value?.[property];
  } catch {
    return undefined;
  }
}

function safeErrorName(value) {
  return typeof value === 'string' && safeErrorNames.has(value) ? value : 'OtherError';
}

function safeCode(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && safeErrorCodes.has(value)) return value;
  return undefined;
}

function safeSyscall(value) {
  return typeof value === 'string' && safeSyscalls.has(value) ? value : undefined;
}

function serverErrorFields(error) {
  if (!error) return { errorName: null, errorCode: null };
  return {
    errorName: safeErrorName(readProperty(error, 'name')),
    errorCode: safeCode(readProperty(error, 'code')) ?? null,
  };
}

export function mongoConnectionDiagnostics(error, connectionEverSucceeded) {
  const cause = readProperty(error, 'cause');
  const reason = readProperty(error, 'reason');
  const serverMap = readProperty(reason, 'servers');
  const serverDescriptions = serverMap instanceof Map ? [...serverMap.values()] : [];
  const topologyType = readProperty(reason, 'type');

  return {
    nodeVersion: process.version,
    errorName: safeErrorName(readProperty(error, 'name')),
    errorCode: safeCode(readProperty(error, 'code')) ?? null,
    syscall: safeSyscall(readProperty(error, 'syscall')) ?? null,
    errno: safeCode(readProperty(error, 'errno')) ?? null,
    causeName: cause ? safeErrorName(readProperty(cause, 'name')) : null,
    causeCode: cause ? safeCode(readProperty(cause, 'code')) ?? null : null,
    topologyType: typeof topologyType === 'string' && safeTopologyTypes.has(topologyType)
      ? topologyType
      : 'Unknown',
    servers: serverDescriptions.map((server) => {
      const serverType = readProperty(server, 'type');
      return {
        type: typeof serverType === 'string' && safeServerTypes.has(serverType) ? serverType : 'Unknown',
        ...serverErrorFields(readProperty(server, 'error')),
      };
    }),
    connectionEverSucceeded: connectionEverSucceeded === true,
  };
}
