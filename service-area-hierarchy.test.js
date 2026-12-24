import test from 'node:test';
import assert from 'node:assert/strict';
import { proposedBangladeshServiceAreas } from './bangladesh-service-area-data.js';
import { selectableServiceAreas, serviceAreaOperational } from './service-area-hierarchy.js';

function materialize(definitions) {
  const ids = new Map();
  return definitions.map((definition, index) => {
    const _id = `id-${index + 1}`;
    const item = {
      _id,
      name: definition.name,
      kind: definition.kind,
      active: definition.active ?? false,
      verified: definition.active === true,
      ...(definition.parentSeedKey && { parentId: ids.get(definition.parentSeedKey) }),
    };
    ids.set(definition.seedKey, _id);
    return item;
  });
}

test('all proposed Bangladesh records are inactive and the seed keys are unique', () => {
  const definitions = proposedBangladeshServiceAreas();
  assert.equal(new Set(definitions.map((item) => item.seedKey)).size, definitions.length);
  assert.ok(definitions.every((item) => item.active === false));
  assert.equal(definitions.filter((item) => item.kind === 'city').length, 7);
  assert.equal(definitions.filter((item) => item.kind === 'zone').length, 8);
  assert.equal(definitions.filter((item) => item.kind === 'area').length, 43);
  assert.ok(definitions.every((item) => !item.parentSeedKey || definitions.some((parent) => parent.seedKey === item.parentSeedKey)));
});

test('customer options include only active leaf areas with every parent active', () => {
  const records = materialize([
    { seedKey: 'city', kind: 'city', name: 'Dhaka', active: true },
    { seedKey: 'zone', kind: 'zone', name: 'Mirpur', parentSeedKey: 'city', active: true },
    { seedKey: 'area', kind: 'area', name: 'Pallabi', parentSeedKey: 'zone', active: true },
    { seedKey: 'inactive', kind: 'area', name: 'Rupnagar', parentSeedKey: 'zone', active: false },
    { seedKey: 'blocked-city', kind: 'city', name: 'Sylhet', active: false },
    { seedKey: 'blocked-zone', kind: 'zone', name: 'Sylhet Central', parentSeedKey: 'blocked-city', active: true },
    { seedKey: 'blocked-area', kind: 'area', name: 'Zindabazar', parentSeedKey: 'blocked-zone', active: true },
  ]);
  const available = selectableServiceAreas(records);
  assert.deepEqual(available.map((area) => area.name), ['Pallabi']);
  assert.equal(available[0].displayName, 'Dhaka > Mirpur > Pallabi');
  records[2].verified = false;
  assert.deepEqual(selectableServiceAreas(records), []);
  records[2].verified = true;
  records[1].active = false;
  assert.deepEqual(selectableServiceAreas(records), []);
});

test('legacy flat active areas stay selectable and areas cannot bypass inactive parents', () => {
  const legacy = { _id: 'legacy', name: 'Legacy Area', active: true };
  assert.equal(selectableServiceAreas([legacy]).length, 1);
  const city = { _id: 'city', name: 'Dhaka', kind: 'city', active: false };
  const zone = { _id: 'zone', name: 'Mirpur', kind: 'zone', parentId: 'city', active: true };
  const area = { _id: 'area', name: 'Pallabi', kind: 'area', parentId: 'zone', active: true, verified: true };
  const byId = new Map([city, zone, area].map((record) => [record._id, record]));
  assert.equal(serviceAreaOperational(area, byId), false);
});
