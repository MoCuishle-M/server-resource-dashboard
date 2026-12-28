import type { Group, Resource, ResourceTimeBlock } from "./types";

export const timeBlockLabels = { emergency: "紧急占用", upgrade: "正在升级" };
export const timeBlockTitle = (block: Pick<ResourceTimeBlock, "kind" | "label">) =>
  `${block.label ? `${block.label} · ` : ""}${timeBlockLabels[block.kind]}`;

export function timeBlockDisplayTitle(block: ResourceTimeBlock, groups: Group[]) {
  const group = block.groupId && groups.find(g => g.id === block.groupId);
  return group ? `${group.name} · ${timeBlockTitle(block)}` : timeBlockTitle(block);
}

export function matchesGroupEmergency(block: ResourceTimeBlock, group: Group) {
  if (block.kind !== "emergency") return false;
  if (block.groupId !== undefined) return block.groupId === group.id;
  // Older markers may record the team only in the description, e.g. “MM1组…”.
  const name = group.name.trim();
  if (!name) return false;
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9_])${literal}(?![a-z0-9_])`, "i").test(block.label);
}

type Range = { startAt: string; endAt: string };
export function overlappingTimeBlocks(resource: Pick<Resource, "timeBlocks"> | undefined, range: Range) {
  if (!(Date.parse(range.startAt) < Date.parse(range.endAt))) return [];
  return (resource?.timeBlocks ?? []).filter(b => b.status === "active"
    && Date.parse(b.startAt) < Date.parse(range.endAt) && Date.parse(b.endAt) > Date.parse(range.startAt));
}
export function currentTimeBlock(resource: Pick<Resource, "timeBlocks"> | undefined, now: string) {
  return (resource?.timeBlocks ?? []).find(b => b.status === "active" && b.startAt <= now && b.endAt > now);
}
