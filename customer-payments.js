import mongoose from 'mongoose';
import { z } from 'zod';
import { identifiers } from './customer-dashboard.js';

const pageSize = 10;
const querySchema = z
  .object({
    search: z.string().trim().max(80).default(''),
    status: z.enum(['ALL', 'UNPAID', 'PENDING', 'PAID', 'FAILED']).default('ALL'),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    page: z.coerce.number().int().min(1).max(10000).default(1),
  })
  .strict()
  .refine(
    (query) => !query.from || !query.to || query.from <= query.to,
    'Start date must be on or before end date'
  );

function ownerFilter(req) {
  return { ...req.dataScope, customerId: { $in: identifiers(req.customerId) } };
}

function dateRange(query) {
  const range = {};
  if (query.from) range.$gte = new Date(`${query.from}T00:00:00+06:00`);
  if (query.to)
    range.$lt = new Date(
      new Date(`${query.to}T00:00:00+06:00`).getTime() + 86400000
    );
  return range;
}

function privateResponse(res, data) {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data });
}

export async function listCustomerPayments(req, res) {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success)
    return res.status(400).json({
      success: false,
      message: 'Invalid payment filters or date range',
    });

  const query = parsed.data;
  const owner = ownerFilter(req);
  const filter = { ...owner };
  if (query.status !== 'ALL') filter.status = query.status;
  if (query.from || query.to) filter.createdAt = dateRange(query);
  if (query.search) {
    const search = new RegExp(RegExp.escape(query.search), 'i');
    const alternatives = [
      { transactionId: search },
      { providerTransactionId: search },
      { requestNumber: search },
    ];
    if (mongoose.isObjectIdOrHexString(query.search)) {
      alternatives.push({ _id: new mongoose.Types.ObjectId(query.search) });
    }
    filter.$or = alternatives;
  }

  const payments = mongoose.connection.db.collection('payments');
  const summaryPipeline = [
    { $match: owner },
    {
      $group: {
        _id: null,
        totalPayments: { $sum: 1 },
        totalAmountPaid: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ['$status', 'PAID'] },
                  { $eq: [{ $type: '$verifiedAt' }, 'date'] },
                  { $gte: ['$amount', 0] },
                ],
              },
              '$amount',
              0,
            ],
          },
        },
        pendingPayments: {
          $sum: { $cond: [{ $in: ['$status', ['UNPAID', 'PENDING']] }, 1, 0] },
        },
        failedPayments: {
          $sum: { $cond: [{ $eq: ['$status', 'FAILED'] }, 1, 0] },
        },
      },
    },
  ];
  const [summaryResults, total] = await Promise.all([
    payments.aggregate(summaryPipeline).toArray(),
    payments.countDocuments(filter),
  ]);
  const records = await payments
    .find(filter, {
      projection: {
        isDemo: 1,
        requestNumber: 1,
        amount: 1,
        status: 1,
        createdAt: 1,
        verifiedAt: 1,
        transactionId: 1,
        providerTransactionId: 1,
        paymentMethod: 1,
        providerReference: 1,
      },
    })
    .sort({ createdAt: -1, _id: -1 })
    .skip((query.page - 1) * pageSize)
    .limit(pageSize)
    .toArray();

  const summary = summaryResults[0] ?? {
    totalPayments: 0,
    totalAmountPaid: 0,
    pendingPayments: 0,
    failedPayments: 0,
  };
  return privateResponse(res, {
    summary: {
      totalPayments: summary.totalPayments,
      totalAmountPaid: summary.totalAmountPaid,
      pendingPayments: summary.pendingPayments,
      failedPayments: summary.failedPayments,
    },
    records: records.map((payment) => ({
      id: String(payment._id),
      transactionId:
        payment.transactionId ||
        payment.providerTransactionId ||
        String(payment._id),
      isDemo: payment.isDemo === true,
      requestNumber: payment.requestNumber,
      amount: payment.amount,
      status: payment.status,
      createdAt: payment.createdAt,
      verifiedAt: payment.verifiedAt,
      paymentMethod: payment.paymentMethod,
      providerReference: payment.providerReference,
    })),
    total,
    page: query.page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
}
