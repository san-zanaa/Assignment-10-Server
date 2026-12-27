export function resolveClientOrigin(value, nodeEnv = process.env.NODE_ENV) {
  const configured = typeof value === 'string' ? value.trim() : '';
  if (!configured && nodeEnv === 'production') {
    throw new Error('CLIENT_URL must be configured for production.');
  }
  const candidate = configured || 'http://localhost:3000';
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('CLIENT_URL must be an absolute HTTP(S) origin.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('CLIENT_URL must be an absolute HTTP(S) origin without credentials, path, or query.');
  }
  const hostname = parsed.hostname.toLowerCase();
  const loopbackHost = hostname === 'localhost' || hostname.endsWith('.localhost') ||
    hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1' ||
    hostname === '0.0.0.0';
  if (nodeEnv === 'production' && (parsed.protocol !== 'https:' || loopbackHost)) {
    throw new Error('CLIENT_URL must use HTTPS on a public host in production.');
  }
  return parsed.origin;
}
