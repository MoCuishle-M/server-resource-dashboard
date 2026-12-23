import type { Actor, Resource, SiteSettings, State } from "./types";

// Keep the retired 04 rack off on existing sites. New racks opt in automatically.
export const excludedRacks = (settings?: SiteSettings) => settings?.excludedRacks ?? ["blue:A5:04"];

// Numbered blue cabinets have been imported as A12, B12, 12柜 and 计算柜12.
// Keep the short ID stable for saved scope keys and display the canonical Chinese name.
export function normalizeRackId(value: string | undefined, zone: Resource["zone"] = "blue") {
  const raw = value?.trim() ?? "";
  const pattern = zone === "blue"
    ? /^(?:蓝区[\s·-]*)?(?:计算柜|机柜|柜|A|B)?\s*0*([1-9]\d*)\s*柜?$/i
    : /^(?:计算柜|机柜|柜)?\s*0*([1-9]\d*)\s*柜?$/;
  const match = raw.match(pattern);
  return match && Number.isSafeInteger(Number(match[1])) ? String(Number(match[1])).padStart(2, "0") : raw;
}

export function rackDisplayName(id: string) {
  return /^\d+$/.test(id) ? "计算柜" + id : id;
}

export function blueRackNumber(resource: Pick<Resource, "zone" | "name" | "rack">) {
  if (resource.zone !== "blue" && (resource.zone || !resource.name.trim().startsWith("蓝区"))) return null;
  // Older records only have the cabinet in the server name. An explicit rack always wins.
  const id = resource.rack?.trim()
    ? normalizeRackId(resource.rack, "blue")
    : resource.name.trim().match(/^(?:蓝区[\s·-]*)?(?:计算柜|机柜|柜)\s*0*([1-9]\d*)(?!\d)/)?.[1];
  return id && /^\d+$/.test(id) && Number.isSafeInteger(Number(id)) && Number(id) > 0 ? Number(id) : null;
}

export function resourceRackId(r: Resource) {
  const blue = blueRackNumber(r);
  return blue === null ? normalizeRackId(r.rack, r.zone || "") : String(blue).padStart(2, "0");
}

// Keep named racks such as 苏州超一 and C04-B03 distinct from numbered cabinets.
export function rackInfo(r: Resource) {
  const number = blueRackNumber(r);
  const zone = r.zone || (number !== null ? "blue" : undefined);
  if (!zone) return null;
  const family = r.family || (zone === "blue" ? "A5" : r.name.match(/A[35]/i)?.[0].toUpperCase() || "");
  const id = resourceRackId(r) || "未登记机柜";
  const label = rackDisplayName(id);
  const location = r.location?.trim() ?? "";
  const area = [zone === "blue" ? "蓝区" : "绿区", family].filter(Boolean).join(" ")
    + " · " + (location || "未登记机房");
  const key = JSON.stringify([zone, family, location, id]);
  return { key, legacyKey: [zone, family, id].join(":"), area, label, title: area + " · " + label };
}

export function rackEnabled(resource: Resource, settings?: SiteSettings) {
  const rack = rackInfo(resource);
  const excluded = excludedRacks(settings);
  return !rack || (!excluded.includes(rack.key) && !excluded.includes(rack.legacyKey));
}

export const physicalRackKey = (r: Resource) => rackInfo(r)?.key ?? JSON.stringify([r.zone, r.family, r.location.trim(), resourceRackId(r) || "未分柜"]);

export function excludedResourceIds(s: Pick<State, "resources" | "settings">) {
  return new Set(s.resources.filter(r => !rackEnabled(r, s.settings)).map(r => r.id));
}

// Legacy import and allocation code already treats hidden resources as unavailable.
// Keep the records for historical lookups without writing this flag to inventory.
export function legacyPlanningResources(s: State) {
  return s.resources.map(r => rackEnabled(r, s.settings) ? r : { ...r, hidden: true });
}

export function inventoryRacks(resources: Resource[]) {
  type Entry = NonNullable<ReturnType<typeof rackInfo>> & { count: number; hidden: number; unavailable: number };
  const racks = new Map<string, Entry>();
  for (const resource of resources) {
    const info = rackInfo(resource);
    if (!info) continue;
    const rack = racks.get(info.key) ?? { ...info, count: 0, hidden: 0, unavailable: 0 };
    if (!resource.deleted) {
      rack.count++;
      if (resource.hidden) rack.hidden++;
      else if (resource.status !== "available") rack.unavailable++;
    }
    racks.set(info.key, rack);
  }
  return racks;
}

/** Expand an older whole-area exclusion to the physical cabinets currently recorded. */
export function concreteExcludedRacks(settings: SiteSettings, resources: Resource[]) {
  const excluded = new Set(excludedRacks(settings));
  const racks = [...inventoryRacks(resources).values()];
  for (const rack of racks) {
    if (excluded.has(rack.legacyKey)) excluded.add(rack.key);
  }
  for (const rack of racks) excluded.delete(rack.legacyKey);
  return [...excluded];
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
  return !!r.hidden;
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
