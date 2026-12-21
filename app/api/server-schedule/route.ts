import { env } from "cloudflare:workers";
import { DomainError } from "@/lib/domain";
import { loadState } from "@/lib/repository";
import { context, errorResponse } from "@/lib/server";
import { authorizeServerSchedule, saveServerScheduleReceipts, serverScheduleProjection, weeklyHostStatus } from "@/lib/server-schedule-sync";

export const dynamic = "force-dynamic";
const response = (value: unknown) => Response.json(value, { headers: { "Cache-Control": "no-store" } });

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    if (params.get("bridge") === "1") {
      await authorizeServerSchedule(request, env.SERVER_SCHEDULE_SYNC_TOKEN);
      if (!env.DB) throw new DomainError(503, "数据库尚未连接");
      const targets = (params.get("targets") ?? "").split(",").filter(Boolean);
      if (targets.length > 512 || targets.some(id => id.length > 120)) throw new DomainError(400, "同步主机列表无效");
      return response(serverScheduleProjection(await loadState(env.DB, () => "none"), targets, new Date().toISOString()));
    }
    const { s, actor, db } = await context({ includeAudits: false });
    if (actor.role !== "admin") throw new DomainError(403, "只有管理员可以查看同步回执");
    const plan = s.weeklyPlans.find(p => p.id === params.get("planId"));
    if (!plan) throw new DomainError(404, "周计划不存在");
    return response(await weeklyHostStatus(db, s, plan));
  } catch (error) { return errorResponse(error); }
}

export async function POST(request: Request) {
  try {
    await authorizeServerSchedule(request, env.SERVER_SCHEDULE_SYNC_TOKEN);
    if (!env.DB) throw new DomainError(503, "数据库尚未连接");
    if (!request.headers.get("content-type")?.startsWith("application/json")) throw new DomainError(415, "请使用 JSON 回执");
    const raw = await request.text();
    if (raw.length > 400000) throw new DomainError(413, "同步回执过长");
    let body: unknown;
    try { body = JSON.parse(raw); } catch { throw new DomainError(400, "同步回执格式错误"); }
    return response(await saveServerScheduleReceipts(env.DB, await loadState(env.DB, () => "none"), body, new Date().toISOString()));
  } catch (error) { return errorResponse(error); }
}
