import { z } from "zod";
import { DomainError } from "./domain";
import { classifyBookings } from "./priority";
import type { State, WeeklyPlan } from "./types";

const key = z.string().min(1).max(120);
const receipt = z.object({
  planId: key, draftId: key, resourceId: key, state: z.enum(["success", "failed", "unconfigured"]),
});
const report = z.object({ checkedAt: z.string().datetime(), receipts: z.array(receipt).max(1500) });
type Receipt = z.infer<typeof receipt>;

export async function authorizeServerSchedule(request: Request, secret: string | undefined) {
  if (!secret || !/^[A-Za-z0-9_-]{32,200}$/.test(secret)) throw new DomainError(503, "服务器同步尚未配置");
  const header = request.headers.get("authorization") ?? "";
  if (!/^Bearer [A-Za-z0-9_-]{32,200}$/.test(header)) throw new DomainError(401, "服务器同步认证失败");
  const digests = await Promise.all([header.slice(7), secret].map(async value =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))));
  let difference = 0;
  for (let n = 0; n < digests[0].length; n++) difference |= digests[0][n] ^ digests[1][n];
  if (difference) throw new DomainError(401, "服务器同步认证失败");
}

export function serverScheduleProjection(s: State, targets: string[], now: string) {
  const ids = new Set(targets);
  // Include the current Beijing day's elapsed slots so login can still show today's full agenda.
  const cutoff = new Date(Date.parse(now) - 24 * 3600000).toISOString();
  const resources = s.resources.filter(r => ids.has(r.id) && !r.deleted && !r.hidden)
    .map(r => ({ id: r.id, ip: r.ip, status: r.status, sharingMode: r.sharingMode, deleted: false,
      timeBlocks: r.timeBlocks?.filter(b => b.endAt > cutoff).map(b => ({ kind: b.kind, status: b.status, startAt: b.startAt, endAt: b.endAt })) }));
  const bookings = classifyBookings(s.bookings, s.requests, s.resources).filter(b => ids.has(b.resourceId) && b.status === "scheduled" && b.endAt > cutoff)
    .map(b => ({
      id: b.id, resourceId: b.resourceId, requestId: b.requestId, priority: b.priority, groupId: b.groupId,
      startAt: b.startAt, endAt: b.endAt, status: b.status, sharedRoutine: b.sharedRoutine, weeklyUse: b.weeklyUse ?? "multi",
    }));
  const requests = new Set(bookings.map(b => b.requestId)), groups = new Set(bookings.map(b => b.groupId));
  const published = s.weeklyPlans.filter(p => p.v3?.published && p.endAt && p.endAt > now)
    .map(p => ({ planId: p.id, draftId: p.v3!.published!.draftId, hosts: p.v3!.published!.hosts }));
  return {
    checkedAt: now, published, resources, bookings,
    requests: s.requests.filter(r => requests.has(r.id)).map(r => ({ id: r.id, weeklySection: r.weeklySection })),
    groups: s.groups.filter(g => groups.has(g.id)).map(g => ({ id: g.id, name: g.name })),
  };
}

export async function saveServerScheduleReceipts(db: D1Database, s: State, body: unknown, now: string) {
  const data = report.safeParse(body);
  if (!data.success) throw new DomainError(400, "同步回执格式错误");
  const { receipts } = data.data;
  const checkedAt = new Date(data.data.checkedAt).toISOString();
  if (checkedAt > now || Date.parse(now) - Date.parse(checkedAt) > 2 * 3600000) throw new DomainError(409, "同步回执时间已过期");
  const pending = new Map<string, D1PreparedStatement>();
  const plans = new Map(s.weeklyPlans.map(p => [p.id, p.v3?.published]));
  for (const entry of receipts) {
    const published = plans.get(entry.planId);
    if (!published || published.draftId !== entry.draftId || checkedAt < published.publishedAt || !published.hosts.includes(entry.resourceId)) continue;
    pending.set(JSON.stringify([entry.planId, entry.resourceId]), db.prepare(
      "INSERT INTO weekly_sync_receipts (plan_id, resource_id, draft_id, state, checked_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(plan_id, resource_id) DO UPDATE SET draft_id = excluded.draft_id, state = excluded.state, checked_at = excluded.checked_at " +
      "WHERE excluded.checked_at >= weekly_sync_receipts.checked_at",
    ).bind(entry.planId, entry.resourceId, entry.draftId, entry.state, checkedAt));
  }
  const statements = [...pending.values()];
  for (let i = 0; i < statements.length; i += 75) await db.batch(statements.slice(i, i + 75));
  return { saved: statements.length };
}

export async function weeklyHostStatus(db: D1Database, s: State, plan: WeeklyPlan) {
  const published = plan.v3?.published;
  if (!published) throw new DomainError(404, "未找到已发布的周计划");
  const saved = await db.prepare(
    "SELECT resource_id, state, checked_at FROM weekly_sync_receipts WHERE plan_id = ? AND draft_id = ?",
  ).bind(plan.id, published.draftId).all<{ resource_id: string; state: Receipt["state"]; checked_at: string }>();
  const byId = new Map(saved.results.map(r => [r.resource_id, r]));
  return { hosts: published.hosts.map(id => {
    const latest = byId.get(id);
    return { id, name: s.resources.find(r => r.id === id)?.name ?? id, state: latest?.state ?? "pending", updatedAt: latest?.checked_at };
  }) };
}
