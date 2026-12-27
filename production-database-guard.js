const forbiddenDatabaseNames = new Set(['test', 'ecocycle_local_demo']);

export function databaseNameFromMongoUri(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return null;
  try {
    const parsed = new URL(uri.trim());
    if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol)) return null;
    const encodedName = parsed.pathname.replace(/^\//, '');
    if (!encodedName) return null;
    return decodeURIComponent(encodedName);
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
    forbiddenDatabaseNames.has(normalizedName) ||
    normalizedName.startsWith('ecocycle_demo_')
  ) {
    throw new Error('Production MongoDB configuration must select a dedicated production database.');
  }
  return databaseName;
}
