import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { requireOperator, requireAdmin } from './customer-dashboard.js';
import { getOperatorProfile, updateOperatorProfile, operatorProfileSchema } from './operator-profile.js';
import { adminOperatorProfileSchema, updateAdminOperatorProfile } from './admin-operators.js';

test('operator name validation reuses the existing Admin profile rules', () => {
  assert.equal(operatorProfileSchema, adminOperatorProfileSchema);
  assert.deepEqual(operatorProfileSchema.parse({ name: '  Operator One  ' }), { name: 'Operator One' });
  for (const body of [{}, { name: '' }, { name: 'A' }, { name: ' '.repeat(10) }, { name: 'x'.repeat(101) }, { name: 1 }, { name: 'Valid name', role: 'admin' }, { name: 'Valid name', operatorId: 'another' }, { name: 'Valid name', phone: '01700000000' }, { name: 'Valid name', serviceArea: 'Other' }, { name: 'Valid name', active: true }, { name: 'Valid name', image: 'https://example.test/photo.png' }, { name: 'Valid name', email: 'other@example.test' }]) {
    assert.equal(operatorProfileSchema.safeParse(body).success, false);
  }
});

test('verified operator may read and change only their name using their own identity', async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...await exportJWK(publicKey), kid: 'profile-test', alg: 'EdDSA' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [jwk] }));
  const issuer = process.env.JWT_ISSUER || (process.env.BETTER_AUTH_URL || process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const token = (id, role) => new SignJWT({ role, sessionId: `session-${id}` }).setProtectedHeader({ alg: 'EdDSA', kid: jwk.kid }).setSubject(id).setIssuer(issuer).setAudience(process.env.JWT_AUDIENCE || 'ecocycle-api').setIssuedAt().setExpirationTime('5m').sign(privateKey);

  const first = { _id: 'operator-a', name: 'Original operator', email: 'operator@example.test', role: 'operator', active: true, createdAt: new Date('2026-12-01T00:00:00Z'), image: 'https://example.test/avatar.png', permission: 'internal-only', passwordHash: 'private' };
  const second = { _id: 'operator-b', name: 'Another operator', email: 'other@example.test', role: 'operator' };
  const users = [first, second, { _id: 'operator-inactive', role: 'operator', active: false }, { _id: 'operator-banned', role: 'operator', banned: true }, { _id: 'customer-a', role: 'customer' }, { _id: 'admin-a', role: 'admin' }];
  const original = structuredClone(first);
  const previousDb = mongoose.connection.db, previousState = mongoose.connection.readyState;
  t.after(() => { mongoose.connection.db = previousDb; mongoose.connection.readyState = previousState; });
  let writes = 0;
  function find(filter) {
    return users.find((user) => filter._id.$in.includes(user._id) && (!filter.role || user.role === filter.role) && (filter.active?.$ne === undefined || user.active !== filter.active.$ne) && (filter.banned?.$ne === undefined || user.banned !== filter.banned.$ne));
  }
  function select(user, projection) {
    if (!user) return null;
    return Object.fromEntries(Object.entries(user).filter(([key]) => key === '_id' || projection[key] === 1));
  }
  mongoose.connection.db = { collection(name) {
    if (name === 'session') return { findOne: async () => ({ _id: 'fixture-session' }) };
    assert.equal(name, 'user');
    return {
      async findOne(filter, { projection }) { return select(find(filter), projection); },
      async findOneAndUpdate(filter, update, options) {
        assert.deepEqual(Object.keys(update.$set).sort(), ['name', 'updatedAt']);
        assert.equal(options.projection.passwordHash, undefined);
        assert.equal(options.returnDocument, 'after');
        const user = find(filter);
        if (!user) return null;
        Object.assign(user, update.$set); writes++;
        return select(user, options.projection);
      },
    };
  } };
  mongoose.connection.readyState = 1;
  const a = await token('operator-a','operator'), b = await token('operator-b','operator'), admin = await token('admin-a','admin'), customer = await token('customer-a','customer');
  async function invoke(handler, jwt, { body = {}, query = {}, params = {}, middleware = requireOperator } = {}) {
    const req = { get: name => name === 'authorization' && jwt ? `Bearer ${jwt}` : undefined, body, query, params };
    const res = { code: 200, headers: {}, status(code) { this.code = code; return this; }, set(name,value) { this.headers[name] = value; return this; }, json(data) { this.data = data; return this; } };
    await middleware(req,res,()=>handler(req,res)); return res;
  }
  const profile = await invoke(getOperatorProfile,a);
  assert.equal(profile.code,200); assert.equal(profile.headers['Cache-Control'],'private, no-store');
  assert.deepEqual(profile.data.data,{id:first._id,name:first.name,email:first.email,image:first.image,createdAt:first.createdAt,status:'ACTIVE',phone:null,serviceArea:null});
  assert.equal((await invoke(getOperatorProfile,b)).data.data.id,second._id);
  const sparse = (await invoke(getOperatorProfile,b)).data.data;
  assert.equal(sparse.image,null); assert.equal(sparse.createdAt,null); assert.equal(sparse.phone,null);
  for(const handler of [getOperatorProfile,updateOperatorProfile]) {
    assert.equal((await invoke(handler,null)).code,401);
    assert.equal((await invoke(handler,'invalid')).code,401);
    assert.equal((await invoke(handler,customer)).code,403);
    assert.equal((await invoke(handler,admin)).code,403);
    assert.equal((await invoke(handler,await token('operator-inactive','operator'))).code,403);
    assert.equal((await invoke(handler,await token('operator-banned','operator'))).code,403);
    assert.equal((await invoke(handler,a,{query:{operatorId:'operator-b'}})).code,400);
  }
  assert.equal((await invoke(updateOperatorProfile,a,{body:{name:'A'}})).code,400);
  for(const field of ['operatorId','id','role','email','phone','serviceArea','permissions','active','banned','image','createdAt']) {
    assert.equal((await invoke(updateOperatorProfile,a,{body:{name:'Valid', [field]:'operator-b'}})).code,400);
  }
  assert.equal(writes,0);
  const updated = await invoke(updateOperatorProfile,a,{body:{name:'  Updated operator  '}});
  assert.equal(updated.code,200); assert.equal(updated.data.data.name,'Updated operator'); assert.equal(writes,1);
  assert.equal((await invoke(getOperatorProfile,a)).data.data.name,'Updated operator');
  assert.equal(second.name,'Another operator');
  const {name,updatedAt,...unchanged}=first; const {name:oldName,...oldFields}=original;
  assert.deepEqual(unchanged,oldFields); assert.ok(updatedAt instanceof Date);
  assert.equal((await invoke(updateAdminOperatorProfile,admin,{middleware:requireAdmin,params:{operatorId:'operator-a'},body:{name:'Admin update'}})).code,200);
  assert.equal((await invoke(getOperatorProfile,a)).data.data.name,'Admin update');
  assert.equal((await invoke(updateAdminOperatorProfile,a,{middleware:requireAdmin,params:{operatorId:'operator-b'},body:{name:'Unauthorized update'}})).code,403);
  assert.equal(second.name,'Another operator');
});
