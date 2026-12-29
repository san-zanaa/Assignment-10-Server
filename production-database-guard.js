const nonProductionDatabase = /^ecocycle_(?:local_demo|demo|e2e|requests_test)(?:_|$)/;
const mongoUriPattern = /^(mongodb(?:\+srv)?:\/\/)([^/?#]+)\/([^/?#]+)(?:\?[^#]*)?$/i;

export function databaseNameFromMongoUri(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return null;
  const match = mongoUriPattern.exec(uri.trim());
  if (!match || /\s/.test(uri.trim())) return null;
  const [, scheme, authority, encodedDatabase] = match;
  const atCount = [...authority].filter(character => character === '@').length;
  const atIndex = authority.lastIndexOf('@');
  const credentials = atIndex >= 0 ? authority.slice(0, atIndex) : '';
  const hosts = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
  if (!hosts || atCount > 1 || (atIndex >= 0 && !credentials)) return null;
  if (scheme.toLowerCase() === 'mongodb+srv://' && hosts.includes(',')) return null;
  if (hosts.split(',').some(host => !host)) return null;
  try {
    if (credentials) {
      const parts = credentials.split(':');
      if (parts.length > 2 || !parts[0]) return null;
      for (const part of parts) decodeURIComponent(part);
    }
    const databaseName = decodeURIComponent(encodedDatabase);
    if (!databaseName || /[\\/\s]/.test(databaseName)) return null;
    return databaseName;
  } catch {
    return null;
  }
}

export function assertProductionDatabaseConfiguration(nodeEnv, uri) {
  if (nodeEnv !== 'production') return null;
  const databaseName = databaseNameFromMongoUri(uri);
  const normalizedName = databaseName?.toLowerCase();
  if (
    !normalizedName ||
    normalizedName === 'test' ||
    nonProductionDatabase.test(normalizedName)
  ) {
    throw new Error('Production MongoDB configuration must select a dedicated production database.');
  }
  return databaseName;
}

export function resolveMongoUri({ NODE_ENV, MONGODB_URI, MONGODB_URL }) {
  const primary = MONGODB_URI?.trim();
  const legacy = MONGODB_URL?.trim();
  if (NODE_ENV === 'production' && primary && legacy && primary !== legacy) {
    throw new Error('MONGODB_URI and MONGODB_URL must match when both are configured.');
  }
  const uri = primary || legacy;
  assertProductionDatabaseConfiguration(NODE_ENV, uri);
  return uri;
}

export function isAllowedLocalReadOnlyRequest(method, path) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return true;
  return method === 'POST' && [
    '/api/customer/pickup-options/estimate',
    '/api/customer/requests',
  ].includes(path);
}
