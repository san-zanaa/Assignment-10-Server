// A topology check can establish transaction eligibility, but only a real
// transaction can confirm the deployment's permissions and current health.
export function createPaymentReadiness({ connection, ensureIndexes, stripeStatus }) {
  let generation = 0;
  let initialized = false;

  function reset() {
    generation += 1;
    initialized = false;
  }

  async function initialize() {
    reset();
    const attempt = generation;
    if (connection.readyState !== 1 || !connection.db) return false;
    try {
      const db = connection.db;
      const topology = await db.admin().command({ hello: 1 });
      const minimumWireVersion = topology.msg === 'isdbgrid' ? 8 : 7;
      if (topology.logicalSessionTimeoutMinutes == null ||
          (!topology.setName && topology.msg !== 'isdbgrid') ||
          !Number.isInteger(topology.maxWireVersion) ||
          topology.maxWireVersion < minimumWireVersion) return false;
      await ensureIndexes(db);
      if (attempt !== generation || connection.readyState !== 1 || connection.db !== db) return false;
      initialized = true;
      return true;
    } catch {
      return false;
    }
  }

  function ready() {
    return connection.readyState === 1 && initialized &&
      stripeStatus.checkoutAvailable && stripeStatus.webhookAvailable;
  }

  function requireReady(_req, res, next) {
    if (!ready()) return res.status(503).json({ success: false, message: 'Payment service is temporarily unavailable. Please retry.' });
    return next();
  }

  return { initialize, reset, ready, requireReady };
}
