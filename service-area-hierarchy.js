export function serviceAreaKind(record) {
  return record?.kind ?? 'area';
}

export function serviceAreaId(record) {
  return record?._id == null ? '' : String(record._id);
}

export function serviceAreaParentId(record) {
  return record?.parentId == null ? '' : String(record.parentId);
}

export function serviceAreaAncestors(record, byId) {
  const ancestors = [];
  const seen = new Set([serviceAreaId(record)]);
  let parentId = serviceAreaParentId(record);
  while (parentId && ancestors.length < 4) {
    if (seen.has(parentId)) return null;
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) return null;
    ancestors.push(parent);
    parentId = serviceAreaParentId(parent);
  }
  return parentId ? null : ancestors;
}

export function serviceAreaParentsOperational(record, byId) {
  const kind = serviceAreaKind(record);
  if (kind === 'area' && !serviceAreaParentId(record)) return !record.kind;
  const ancestors = serviceAreaAncestors(record, byId);
  if (!ancestors || ancestors.some((ancestor) => ancestor.active !== true)) return false;
  if (kind === 'city') return ancestors.length === 0;
  if (kind === 'zone') return ancestors.length === 1 && serviceAreaKind(ancestors[0]) === 'city';
  return kind === 'area' && ancestors.length === 2 && serviceAreaKind(ancestors[0]) === 'zone' && serviceAreaKind(ancestors[1]) === 'city';
}

export function serviceAreaOperational(record, byId) {
  if (record?.active !== true || !serviceAreaParentsOperational(record, byId)) return false;
  if (serviceAreaKind(record) !== 'area') return true;
  // Existing standalone areas used active as the availability confirmation.
  return record.verified === true || (!record.kind && !serviceAreaParentId(record) && record.verified === undefined);
}

export function serviceAreaLabel(record, byId) {
  const ancestors = serviceAreaAncestors(record, byId);
  if (!ancestors) return record.name;
  return [...ancestors].reverse().map((item) => item.name).concat(record.name).join(' > ');
}

export function selectableServiceAreas(records) {
  const byId = new Map(records.map((record) => [serviceAreaId(record), record]));
  return records
    .filter((record) => serviceAreaKind(record) === 'area' && serviceAreaOperational(record, byId))
    .map((record) => ({ ...record, displayName: serviceAreaLabel(record, byId) }));
}

export function validParentKind(kind, parent) {
  if (kind === 'city') return parent == null;
  if (kind === 'zone') return serviceAreaKind(parent) === 'city';
  if (kind === 'area') return serviceAreaKind(parent) === 'zone';
  return false;
}
