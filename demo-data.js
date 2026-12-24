import { createHash, randomUUID } from 'node:crypto';
import { adminCategoryCreateSchema } from './admin-categories.js';
import { serviceAreaCreateSchema } from './admin-service-areas.js';
import { calculateFee, pickupSchema } from './pickup-requests.js';
import { operatorWeightBodySchema, operatorRecyclingBodySchema } from './operator-requests.js';
import { balanced } from './recycling-rules.js';

export const categories = [
  ['Paper & cardboard', 8, 'Flattened cartons, newspapers and clean office paper.'],
  ['Plastic', 15, 'Rinsed PET bottles and rigid household containers.'],
  ['Glass', 6, 'Intact glass jars and bottles packed in a sturdy box.'],
  ['Metal', 28, 'Aluminium cans, steel tins and small household scrap.'],
  ['Organic', 3, 'Fruit peels, vegetable scraps and tea leaves for composting.'],
  ['E-waste', 35, 'Small electronics, chargers and cables without loose batteries.'],
].map(([name, pricePerKg, description]) =>
  adminCategoryCreateSchema.parse({ name, pricePerKg, description, active: true }));

export const areas = ['Mirpur, Dhaka', 'Dhanmondi, Dhaka', 'Uttara, Dhaka', 'Mohammadpur, Dhaka']
  .map(name => serviceAreaCreateSchema.parse({ name, active: true }));

const names = {
  customer: ['Nusrat Jahan', 'Arif Hossain', 'Farhana Akter', 'Tanvir Ahmed', 'Sharmin Sultana',
    'Rafiul Islam', 'Maliha Chowdhury', 'Sabbir Rahman', 'Tasnim Haque', 'Imran Kabir'],
  operator: ['Mahmud Hasan', 'Jannatul Ferdous', 'Shakil Mia', 'Rumana Begum', 'Asif Karim'],
};
const pad = number => String(number).padStart(2, '0');
export const accounts = Object.entries(names).flatMap(([role, people]) =>
  people.map((name, index) => ({
    name, role, email: `demo.${role}.${pad(index + 1)}@ecocycle.test`,
    active: role !== 'operator' || index < areas.length,
  })));

const locations = ['Section 10', 'Road 8A', 'Sector 7', 'Block B'];
const instructions = ['Leave the sacks beside the gate.', 'Call from the lobby on arrival.',
  'Collect from the ground-floor storeroom.', 'Use the service entrance.'];
const hour = 3600000;
const day = hour * 24;
const shift = (date, hours) => new Date(date.getTime() + hours * hour);

// Each route has one active operator. The first customer and operator share
// examples of every actionable stage, including a partially processed pickup.
export function scenarios(now) {
  const history = Array.from({ length: 24 }, (_, index) => ({
    customer: index % 10, status: 'COMPLETED', daysAgo: 2 + index * 7,
  }));
  return [...history,
    { customer: 0, status: 'REQUESTED', daysAgo: -3 },
    { customer: 1, status: 'APPROVED', daysAgo: -2 },
    { customer: 0, status: 'SCHEDULED', daysAgo: 0 },
    { customer: 2, status: 'SCHEDULED', daysAgo: -1 },
    { customer: 0, status: 'COLLECTED', daysAgo: 1 },
    { customer: 0, status: 'AWAITING_PAYMENT', daysAgo: 2, paymentStatus: 'UNPAID' },
    { customer: 0, status: 'AWAITING_PAYMENT', daysAgo: 3, paymentStatus: 'PENDING' },
    { customer: 0, status: 'AWAITING_PAYMENT', daysAgo: 4, paymentStatus: 'FAILED' },
    { customer: 0, status: 'PAID', daysAgo: 5 },
    { customer: 8, status: 'REJECTED', daysAgo: 1 },
    { customer: 9, status: 'CANCELLED', daysAgo: 1 },
  ].map((scenario, index) => {
    const local = new Date(now.getTime() + 6 * hour - scenario.daysAgo * day);
    const preferredDate = local.toISOString().slice(0, 10);
    const preferredTime = scenario.daysAgo === 0 ? '23:55' : `${pad(9 + index % 7)}:30`;
    return { ...scenario, index, preferredDate, preferredTime, requestNumber: `ECO-DEMO-${pad(index + 1)}` };
  });
}

export function makePickup(scenario, catalog, serviceAreas, customers, operators, adminId, now) {
  const { customer, index, status, preferredDate, preferredTime, requestNumber } = scenario;
  const route = customer % serviceAreas.length;
  const area = serviceAreas[route];
  const owner = customers[customer];
  const operator = operators[route];
  const preferredAt = new Date(`${preferredDate}T${preferredTime}:00+06:00`);
  const createdAt = new Date(Math.min(now.getTime() - 30 * 60000, preferredAt.getTime() - 36 * hour));
  const lines = [catalog[index % catalog.length], catalog[(index + 1 + index % 4) % catalog.length]];
  const { idempotencyKey, ...details } = pickupSchema.parse({
    idempotencyKey: randomUUID(),
    categories: lines.map((line, i) => ({
      categoryId: String(line._id), estimatedWeight: (8 + (index * 7 + i * 5) % 40) / 2,
      notes: line.description,
    })),
    contactName: owner.name, phone: `+88010000000${pad(customer + 1)}`,
    address: `Demo house ${customer + 1}, ${locations[route]}, ${area.name}`,
    serviceAreaId: String(area._id), preferredDate, preferredTime, instructions: instructions[route],
  });
  const snapshots = details.categories.map((line, i) => ({
    ...line, categoryName: lines[i].name, unitPrice: lines[i].pricePerKg, processingStatus: 'PENDING',
  }));
  const request = {
    isDemo: true, demoKey: requestNumber, requestNumber, idempotencyKey,
    payloadHash: createHash('sha256').update(JSON.stringify(details)).digest('hex'),
    customerId: owner._id, customer: { name: owner.name, email: owner.email },
    categories: snapshots, estimatedFee: calculateFee(snapshots, 'estimatedWeight'), currency: 'BDT',
    pickup: { contactName: details.contactName, phone: details.phone, address: details.address,
      serviceAreaId: details.serviceAreaId, serviceAreaName: area.name, preferredDate, preferredTime,
      preferredAt, instructions: details.instructions },
    status: 'REQUESTED', paymentStatus: 'UNPAID', createdAt, updatedAt: createdAt,
    statusHistory: [{ status: 'REQUESTED', at: createdAt, actorId: String(owner._id) }],
  };
  function advance(next, at, actorId) {
    request.statusHistory.push({ previousStatus: request.status, status: next, at, actorId });
    request.status = next;
    request.updatedAt = at;
  }
  if (status === 'REQUESTED') return { request };
  if (status === 'CANCELLED') {
    request.cancelledAt = shift(createdAt, 0.25);
    advance(status, request.cancelledAt, String(owner._id));
    return { request };
  }
  if (status === 'REJECTED') {
    request.rejectionReason = 'The requested pickup slot was unavailable. Please select a different time.';
    request.rejectedAt = shift(createdAt, 0.25);
    advance(status, request.rejectedAt, adminId);
    return { request };
  }
  advance('APPROVED', shift(createdAt, 0.1), adminId);
  if (status === 'APPROVED') return { request };
  if (!operator.active || operator.banned) throw new Error('Demo operator unavailable.');
  const operatorId = String(operator._id);
  const assignedAt = shift(createdAt, 0.2);
  request.operator = { id: operatorId, name: operator.name, email: operator.email, assignedAt };
  Object.assign(request.pickup, { scheduledDate: preferredDate, scheduledTime: preferredTime, scheduledAt: preferredAt });
  advance('SCHEDULED', assignedAt, adminId);
  if (status === 'SCHEDULED') return { request };
  request.collectionDate = shift(preferredAt, 0.25);
  advance('COLLECTED', request.collectionDate, operatorId);
  if (status === 'COLLECTED') return { request };

  const weights = snapshots.map((line, categoryIndex) => ({
    categoryIndex, actualWeight: line.estimatedWeight + ((index + categoryIndex) % 5 - 2) / 4,
  }));
  operatorWeightBodySchema.parse({ weights });
  for (const { categoryIndex, actualWeight } of weights) snapshots[categoryIndex].actualWeight = actualWeight;
  request.finalFee = calculateFee(snapshots, 'actualWeight');
  advance('AWAITING_PAYMENT', shift(preferredAt, 0.5), operatorId);
  const paid = status === 'COMPLETED' || status === 'PAID';
  request.paymentStatus = paid ? 'PAID' : scenario.paymentStatus;
  const payment = {
    isDemo: true, demoKey: requestNumber, requestNumber, customerId: owner._id,
    transactionId: `DEMO-TXN-${pad(index + 1)}`, currency: 'BDT', amount: request.finalFee,
    paymentMethod: ['Mobile wallet', 'Card', 'Bank transfer'][index % 3],
    status: request.paymentStatus, createdAt: shift(preferredAt, 0.75),
  };
  if (!paid) return { request, payment };
  // A simulated verification date belongs exclusively to the demo dataset.
  payment.verifiedAt = shift(preferredAt, 1);
  advance('PAID', payment.verifiedAt, String(owner._id));
  for (const [categoryIndex, line] of snapshots.entries()) {
    if (status === 'PAID' && categoryIndex > 0) break;
    const actual = Math.round(line.actualWeight * 100);
    const recyclable = Math.round(actual * (75 + (index + categoryIndex) % 6 * 4) / 100);
    const split = { recyclableWeight: recyclable / 100, nonRecyclableWeight: (actual - recyclable) / 100 };
    operatorRecyclingBodySchema.parse({ categoryIndex, ...split });
    Object.assign(line, split, { processingStatus: 'PROCESSED', processedBy: operatorId,
      processedAt: shift(preferredAt, 2 + categoryIndex) });
    if (!balanced(line)) throw new Error('Invalid recycling split.');
    request.updatedAt = line.processedAt;
  }
  if (snapshots.every(line => line.processingStatus === 'PROCESSED' && balanced(line))) {
    advance('COMPLETED', request.updatedAt, operatorId);
  }
  return { request, payment };
}
