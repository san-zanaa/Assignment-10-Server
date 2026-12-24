// Legacy pickups stored the submission time only in createdAt.
export function requestTimeline(request, statuses) {
  const history = Array.isArray(request.statusHistory) ? request.statusHistory : [];
  const events = history
    .filter(event => statuses.includes(event?.status) &&
      event.at instanceof Date && Number.isFinite(event.at.getTime()))
    .map(({ status, at, previousStatus }) => ({
      status, at, ...(statuses.includes(previousStatus) ? { previousStatus } : {}),
    }));
  if (!events.some(event => event.status === 'REQUESTED') &&
      request.createdAt instanceof Date && Number.isFinite(request.createdAt.getTime())) {
    events.push({ status: 'REQUESTED', at: request.createdAt });
  }
  return events.sort((a, b) => a.at - b.at);
}
