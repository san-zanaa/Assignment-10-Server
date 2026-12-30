// One owner for initial connection attempts. After the first success the
// MongoDB driver monitors the topology and reconnects its existing pool.
export function createDatabaseAccess({ connection, connect, now = Date.now, waitMs = 6000 }) {
  let pending;
  let opened = false;
  let retryAt = 0;
  const ready = () => connection.readyState === 1 && Boolean(connection.db);

  function start() {
    if (ready()) opened = true;
    if (pending) return pending;
    if (ready()) return Promise.resolve(true);
    if (opened) {
      // A suspended Function may miss heartbeats. The next heartbeat can
      // restore readyState without a new Mongoose "connected" event.
      pending = new Promise(resolve => {
        const finish = () => {
          clearInterval(poll);
          clearTimeout(deadline);
          resolve(ready());
        };
        const poll = setInterval(() => { if (ready()) finish(); }, 50);
        const deadline = setTimeout(finish, waitMs);
      }).finally(() => { pending = undefined; });
      return pending;
    }
    if (now() < retryAt) return Promise.resolve(false);
    pending = Promise.resolve().then(connect).then(() => {
      opened = ready();
      return opened;
    }).catch(() => false).finally(() => {
      if (!opened) retryAt = now() + 5000;
      pending = undefined;
    });
    return pending;
  }

  async function available() {
    if (ready()) {
      opened = true;
      return true;
    }
    let timer;
    try {
      // A request deadline must never cancel or replace a shared attempt.
      await Promise.race([start(), new Promise(resolve => { timer = setTimeout(resolve, waitMs); })]);
      return ready();
    } finally {
      clearTimeout(timer);
    }
  }

  async function requireDatabase(req, res, next) {
    if (await available()) return next();
    return res.status(503).json({ success: false, message: 'Database unavailable' });
  }
  return { available, requireDatabase, start };
}

const unavailable = new Set([
  'MongoServerSelectionError', 'MongooseServerSelectionError', 'MongoNetworkError',
  'MongoNetworkTimeoutError', 'MongoNotConnectedError', 'MongoTopologyClosedError',
  'MongoOperationTimeoutError', 'MongoPoolClearedError',
]);

export function responseStatus(error) {
  if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) return error.status;
  return unavailable.has(error.name) ? 503 : 500;
}
