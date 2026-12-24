import mongoose from 'mongoose';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';

const authUrl = (
  process.env.BETTER_AUTH_URL ||
  process.env.CLIENT_URL ||
  'http://localhost:3000'
).replace(/\/+$/, '');
const issuer = process.env.JWT_ISSUER || authUrl;
const audience = process.env.JWT_AUDIENCE || 'ecocycle-api';
const jwks = createRemoteJWKSet(new URL(`${authUrl}/api/auth/jwks`));
const pageSize = 5;
export const activeStatuses = [
  'REQUESTED',
  'APPROVED',
  'SCHEDULED',
  'COLLECTED',
  'AWAITING_PAYMENT',
  'PAID',
];
const collectedStatuses = [
  'COLLECTED',
  'AWAITING_PAYMENT',
  'PAID',
  'COMPLETED',
];
const querySchema = z
  .object({
    requestsPage: z.coerce.number().int().min(1).max(10000).default(1),
    paymentsPage: z.coerce.number().int().min(1).max(10000).default(1),
  })
  .strict();

export function identifiers(value) {
  return mongoose.isObjectIdOrHexString(value)
    ? [value, new mongoose.Types.ObjectId(value)]
    : [value];
}

export function requireRole(requiredRole) {
  return async function requireAuthenticatedRole(req, res, next) {
    const match = req.get('authorization')?.match(/^Bearer ([^\s]+)$/i);
    if (!match)
      return res
        .status(401)
        .json({ success: false, message: 'Authentication required' });
    let payload;
    try {
      ({ payload } = await jwtVerify(match[1], jwks, {
        issuer,
        audience,
        algorithms: ['EdDSA'],
        requiredClaims: ['sub', 'exp', 'iat', 'role', 'sessionId'],
      }));
    } catch (error) {
      if (error?.code === 'ERR_JWKS_TIMEOUT' || error?.code === 'ERR_JOSE_GENERIC' || error instanceof TypeError) {
        console.error('Authentication key service request failed', { errorType: error.name });
        return res.status(503).json({ success: false, message: 'Authentication key service unavailable' });
      }
      return res
        .status(401)
        .json({ success: false, message: 'Invalid or expired token' });
    }
    if (
      typeof payload.sub !== 'string' ||
      !payload.sub ||
      typeof payload.sessionId !== 'string' ||
      !payload.sessionId
    ) {
      return res
        .status(401)
        .json({ success: false, message: 'Invalid session' });
    }
    if (payload.role !== requiredRole)
      return res
        .status(403)
        .json({ success: false, message: `${requiredRole} access required` });
    if (mongoose.connection.readyState !== 1)
      return res
        .status(503)
        .json({ success: false, message: 'Database unavailable' });

    // Check live Better Auth user and session records so logout, role changes,
    // and account deactivation take effect immediately.
    const db = mongoose.connection.db;
    const userIds = identifiers(payload.sub);
    const [user, session] = await Promise.all([
      db
        .collection('user')
        .findOne(
          { _id: { $in: userIds } },
          { projection: { isDemo: 1, role: 1, active: 1, banned: 1, name: 1, email: 1, image: 1 } }
        ),
      db
        .collection('session')
        .findOne(
          {
            _id: { $in: identifiers(payload.sessionId) },
            userId: { $in: userIds },
            expiresAt: { $gt: new Date() },
          },
          { projection: { _id: 1 } }
        ),
    ]);
    if (!user || !session)
      return res
        .status(401)
        .json({ success: false, message: 'Session expired' });
    const userRole = user.role;
    if (
      userRole !== requiredRole ||
      user.active === false ||
      user.banned === true
    )
      return res
        .status(403)
        .json({ success: false, message: `${requiredRole} access required` });

    // Only administrators can select a dataset. For other roles the live account decides.
    const demo = requiredRole === 'admin' ? req.get('x-ecocycle-data') === 'demo' : user.isDemo === true;
    req.dataScope = { isDemo: demo ? true : { $ne: true } };
    req.authUserId = payload.sub;
    req.authRole = requiredRole;
    req.authProfile = { name: user.name, email: user.email, image: user.image, active: user.active };
    if (requiredRole === 'customer') {
      req.customerId = payload.sub;
      req.customerProfile = req.authProfile;
    }
    if (requiredRole === 'operator') req.operatorId = payload.sub;
    if (requiredRole === 'admin') req.adminId = payload.sub;
    return next();
  };
}

export const requireCustomer = requireRole('customer');
export const requireOperator = requireRole('operator');
export const requireAdmin = requireRole('admin');

// Read contracts for the domain collections. No collections or sample data are
// created by this endpoint. Request snapshots and verified payment records are
// written by their corresponding operational workflows in future phases.
export async function customerDashboard(req, res) {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success)
    return res
      .status(400)
      .json({ success: false, message: 'Invalid dashboard pagination' });
  const { requestsPage, paymentsPage } = parsed.data;
  const owner = { ...req.dataScope, customerId: { $in: identifiers(req.customerId) } };
  const db = mongoose.connection.db;
  const [requestResults, paymentResults] = await Promise.all([
    db
      .collection('collectionRequests')
      .aggregate([
        { $match: owner },
        {
          $facet: {
            counts: [
              {
                $group: {
                  _id: null,
                  total: { $sum: 1 },
                  pending: {
                    $sum: {
                      $cond: [{ $in: ['$status', activeStatuses] }, 1, 0],
                    },
                  },
                  collected: {
                    $sum: {
                      $cond: [{ $in: ['$status', collectedStatuses] }, 1, 0],
                    },
                  },
                },
              },
            ],
            requests: [
              { $sort: { createdAt: -1, _id: -1 } },
              { $skip: (requestsPage - 1) * pageSize },
              { $limit: pageSize },
              {
                $project: {
                  _id: 0,
                  id: { $toString: '$_id' },
                  isDemo: 1,
                  requestNumber: 1,
                  status: 1,
                  createdAt: 1,
                  estimatedFee: 1,
                  finalFee: 1,
                  categories: {
                    $map: {
                      input: { $ifNull: ['$categories', []] },
                      as: 'category',
                      in: {
                        name: '$$category.categoryName',
                        estimatedWeight: '$$category.estimatedWeight',
                        actualWeight: '$$category.actualWeight',
                      },
                    },
                  },
                },
              },
            ],
            impact: [
              {
                $match: {
                  status: { $in: ['PAID', 'COMPLETED'] },
                  paymentStatus: 'PAID',
                },
              },
              { $unwind: '$categories' },
              {
                $match: {
                  'categories.processingStatus': 'PROCESSED',
                  'categories.recyclableWeight': { $type: 'number', $gte: 0 },
                  'categories.nonRecyclableWeight': {
                    $type: 'number',
                    $gte: 0,
                  },
                },
              },
              {
                $group: {
                  _id: null,
                  recyclableWeight: { $sum: '$categories.recyclableWeight' },
                  nonRecyclableWeight: {
                    $sum: '$categories.nonRecyclableWeight',
                  },
                  processedCategories: { $sum: 1 },
                },
              },
            ],
          },
        },
      ])
      .toArray(),
    db
      .collection('payments')
      .aggregate([
        { $match: owner },
        {
          $facet: {
            total: [{ $count: 'count' }],
            verified: [
              {
                $match: {
                  status: 'PAID',
                  verifiedAt: { $type: 'date' },
                  amount: { $type: 'number', $gte: 0 },
                },
              },
              { $group: { _id: null, total: { $sum: '$amount' } } },
            ],
            payments: [
              { $sort: { createdAt: -1, _id: -1 } },
              { $skip: (paymentsPage - 1) * pageSize },
              { $limit: pageSize },
              {
                $project: {
                  _id: 0,
                  id: { $toString: '$_id' },
                  isDemo: 1,
                  requestNumber: 1,
                  amount: 1,
                  status: 1,
                  createdAt: 1,
                  verifiedAt: 1,
                },
              },
            ],
          },
        },
      ])
      .toArray(),
  ]);
  const requests = requestResults[0] ?? {
    counts: [],
    requests: [],
    impact: [],
  };
  const payments = paymentResults[0] ?? {
    total: [],
    verified: [],
    payments: [],
  };
  const counts = requests.counts[0];
  const impact = requests.impact[0];
  res.set('Cache-Control', 'private, no-store');
  return res.json({
    success: true,
    data: {
      totalRequests: counts?.total ?? 0,
      pendingRequests: counts?.pending ?? 0,
      completedCollections: counts?.collected ?? 0,
      totalPaid: payments.verified[0]?.total ?? 0,
      requests: requests.requests,
      requestPage: requestsPage,
      payments: payments.payments,
      paymentPage: paymentsPage,
      totalPayments: payments.total[0]?.count ?? 0,
      impact: {
        recyclableWeight: impact?.recyclableWeight ?? 0,
        nonRecyclableWeight: impact?.nonRecyclableWeight ?? 0,
        processedCategories: impact?.processedCategories ?? 0,
      },
    },
  });
}
