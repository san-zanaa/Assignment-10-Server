export function isSelectableServiceArea(area) {
  return area?.active === true && typeof area.name === 'string' && Boolean(area.name.trim());
}
