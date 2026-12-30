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
  'MongoStalePrimaryError',
  'MongoSystemError',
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
  'EAI_FAIL',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENODATA',
  'ENOTFOUND',
  'ESERVFAIL',
  'EPIPE',
  'ERR_SSL_CERTIFICATE_VERIFY_FAILED',
  'ERR_SSL_EE_KEY_TOO_SMALL',
  'ERR_SSL_UNSUPPORTED_PROTOCOL',
  'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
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

const safeErrorCodeNames = new Set(['AuthenticationFailed']);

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

function safeErrorCodeName(value) {
  return typeof value === 'string' && safeErrorCodeNames.has(value) ? value : undefined;
}

function safeErrorFields(error) {
  const codeName = safeErrorCodeName(readProperty(error, 'codeName'));
  return {
    errorName: safeErrorName(readProperty(error, 'name')),
    errorCode: safeCode(readProperty(error, 'code')) ?? null,
    errorSyscall: safeSyscall(readProperty(error, 'syscall')) ?? null,
    errorErrno: safeCode(readProperty(error, 'errno')) ?? null,
    ...(codeName ? { errorCodeName: codeName } : {}),
  };
}

function safeCauseChain(error, maxDepth = 4) {
  const causes = [];
  const seen = new Set();
  let current = readProperty(error, 'cause');

  while (current && typeof current === 'object' && causes.length < maxDepth && !seen.has(current)) {
    seen.add(current);
    causes.push(safeErrorFields(current));
    current = readProperty(current, 'cause');
  }

  return causes;
}

function errorChain(error) {
  const chain = [];
  const seen = new Set();
  let current = error;

  while (current && typeof current === 'object' && chain.length < 5 && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = readProperty(current, 'cause');
  }

  return chain;
}

function classifyError(error, topologyType, useTopologyFallback = false) {
  const chain = errorChain(error);
  const fields = chain.map((item) => ({
    name: readProperty(item, 'name'),
    code: readProperty(item, 'code'),
    codeName: readProperty(item, 'codeName'),
    syscall: readProperty(item, 'syscall'),
  }));

  if (fields.some((item) => item.code === 18 || item.codeName === 'AuthenticationFailed')) {
    return 'authentication';
  }

  if (fields.some((item) =>
    (typeof item.code === 'string' && /^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/.test(item.code)) ||
    (typeof item.name === 'string' && /^(TLSError|SSLError)$/.test(item.name)))) {
    return 'tls_ssl';
  }

  if (fields.some((item) =>
    ['EAI_AGAIN', 'EAI_FAIL', 'ENODATA', 'ENOTFOUND', 'ESERVFAIL'].includes(item.code) ||
    ['getaddrinfo', 'lookup', 'querySrv', 'queryTxt', 'uv_getaddrinfo'].includes(item.syscall))) {
    return 'dns_resolution';
  }

  if (fields.some((item) =>
    ['ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT'].includes(item.code) ||
    ['connect', 'read', 'recv', 'send', 'socket', 'uv_tcp_connect', 'write'].includes(item.syscall) ||
    ['MongoNetworkError', 'MongoNetworkTimeoutError'].includes(item.name))) {
    return 'tcp_network';
  }

  if (useTopologyFallback && topologyType === 'ReplicaSetNoPrimary') {
    return 'replica_set_discovery';
  }

  if (fields.some((item) =>
    ['MongoServerSelectionError', 'MongooseServerSelectionError'].includes(item.name))) {
    return 'server_selection';
  }

  return 'unknown';
}

function serverErrorFields(error) {
  return error ? safeErrorFields(error) : {
    errorName: null,
    errorCode: null,
    errorSyscall: null,
    errorErrno: null,
  };
}

export function mongoConnectionDiagnostics(error, connectionEverSucceeded) {
  const cause = readProperty(error, 'cause');
  const reason = readProperty(error, 'reason');
  const serverMap = readProperty(reason, 'servers');
  const serverDescriptions = serverMap instanceof Map ? [...serverMap.values()] : [];
  const topologyType = readProperty(reason, 'type');
  const safeTopologyType = typeof topologyType === 'string' && safeTopologyTypes.has(topologyType)
    ? topologyType
    : 'Unknown';
  const causeChain = safeCauseChain(error);
  const servers = serverDescriptions.map((server) => {
    const serverType = readProperty(server, 'type');
    const serverError = readProperty(server, 'error');
    return {
      type: typeof serverType === 'string' && safeServerTypes.has(serverType) ? serverType : 'Unknown',
      ...serverErrorFields(serverError),
      causes: safeCauseChain(serverError),
      failureCategory: classifyError(serverError, safeTopologyType),
    };
  });
  const memberCategories = [...new Set(servers
    .map((server) => server.failureCategory)
    .filter((category) => category !== 'unknown'))];
  const failureCategory = memberCategories.length === 1
    ? memberCategories[0]
    : memberCategories.length > 1
      ? 'multiple'
      : classifyError(error, safeTopologyType, true);
  const firstCause = causeChain[0];

  return {
    nodeVersion: process.version,
    errorName: safeErrorName(readProperty(error, 'name')),
    errorCode: safeCode(readProperty(error, 'code')) ?? null,
    errorCodeName: safeErrorCodeName(readProperty(error, 'codeName')) ?? null,
    syscall: safeSyscall(readProperty(error, 'syscall')) ?? null,
    errno: safeCode(readProperty(error, 'errno')) ?? null,
    causeName: firstCause?.errorName ?? null,
    causeCode: firstCause?.errorCode ?? null,
    causes: causeChain,
    topologyType: safeTopologyType,
    failureCategory,
    servers,
    connectionEverSucceeded: connectionEverSucceeded === true,
  };
}
