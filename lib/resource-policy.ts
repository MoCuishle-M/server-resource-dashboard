import type { Actor, Resource, SiteSettings, State } from "./types";

// Keep the retired 04 rack off on existing sites. New racks opt in automatically.
export const excludedLiveRacks = (settings: SiteSettings) => settings.excludedLiveRacks ?? [4];

export function liveRackNumber(resource: Resource) {
  if (resource.zone !== "blue" || resource.deleted || !resource.ip.trim()) return null;
  const rack = resource.rack?.trim().match(/^(?:蓝区[\s·-]*)?(?:计算柜|机柜|柜|A|B)?\s*0*([1-9]\d*)\s*柜?$/i);
  return rack && Number.isSafeInteger(Number(rack[1])) ? Number(rack[1]) : null;
}

export function liveRackCounts(resources: Resource[]) {
  const counts = new Map<number, number>();
  for (const resource of resources) {
    if (resource.hidden) continue;
    const rack = liveRackNumber(resource);
    if (rack !== null) counts.set(rack, (counts.get(rack) ?? 0) + 1);
  }
  return counts;
}

export const resourceStatusLabels: Record<Resource["status"], string> = {
  available: "可申请", maintenance: "维护中", unavailable: "不可用", fault: "故障中",
};

export function canViewNpuUsage(actor: Pick<Actor, "role">) {
  return actor.role === "admin" || actor.role === "contact";
}

export function canViewNpuFleet(actor: Pick<Actor, "role">) {
  return actor.role === "admin" || actor.role === "contact" || actor.role === "visitor";
}

export function isResourceHidden(r: Resource, actor: Pick<Actor, "role">) {
  if (actor.role === "admin") return false;
  return !!r.hidden || (actor.role === "visitor" && r.zone === "blue" && r.rack === "计算柜04");
}

/** Apply before serializing, including action responses and demo role changes. */
export function visibleResourceState(s: State, actor: Actor): State {
  if (actor.role === "admin") return s;
  const hidden = new Set(s.resources.filter(r => isResourceHidden(r, actor)).map(r => r.id));
  const privateRequests = new Set(s.requests.filter(r => r.resourceIds.some(id => hidden.has(id))).map(r => r.id));
  const privateBookings = new Set(s.bookings.filter(b => hidden.has(b.resourceId) || privateRequests.has(b.requestId)).map(b => b.id));
  return {
    ...s,
    resources: s.resources.filter(r => !hidden.has(r.id)),
    requests: s.requests.filter(r => !privateRequests.has(r.id)),
    // Visible servers still show their occupancy, even in a mixed-resource request.
    bookings: s.bookings.filter(b => !hidden.has(b.resourceId)).map(b => privateRequests.has(b.requestId)
      ? { ...b, purpose: "资源使用预约" } : b),
    audits: s.audits.filter(a =>
      !a.entityId.split(",").some(id => hidden.has(id) || privateRequests.has(id) || privateBookings.has(id))),
  };
}
