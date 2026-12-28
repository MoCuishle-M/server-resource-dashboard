import { env } from "cloudflare:workers";
import { getChatGPTUser } from "@/app/chatgpt-auth";
import { DomainError, mutate, serializePublic } from "./domain";
import { hasExcelEntries } from "./weekly-meeting";
import { enrollAdmin } from "./admin-enrollment";
import { loadAuditDetail, loadCurrentUseState, loadState, RevisionConflict, saveState } from "./repository";
import { statePatch, stateViewer, type StateRevision } from "./state-patch";
import type { Account, Action, Actor, State } from "./types";
export async function context({ currentUseSince, includeAudits = true }: {
  currentUseSince?: string;
  includeAudits?: boolean;
} = {}) {
  if (!env.DB) throw new DomainError(503, "数据库尚未连接，请联系管理员");
  const u = await getChatGPTUser();
  const configured = ((env as unknown as Record<string, string>).ADMIN_EMAILS ?? "")
    .split(",").map(x => x.trim().toLowerCase()).filter(Boolean);
  const email = u?.email.trim().toLowerCase();
  const s = currentUseSince
    ? await loadCurrentUseState(env.DB, u?.userId ?? null, email ?? null, currentUseSince)
    : await loadState(env.DB, state => {
      if (!includeAudits) return "none";
      if (u && (state.accounts.some(a => a.userId === u.userId && a.role === "admin" && a.status === "approved") ||
          state.invitations.some(i => i.email === email && i.status === "pending") ||
          (email && configured.includes(email)))) return "list";
      return "summary";
    });
  const actor: Actor = {
    userId: u?.userId ?? "",
    email: u?.email ?? "",
    displayName: u?.displayName ?? "访客",
    role: u ? "member" : "visitor",
    groupId: "",
    employeeId: "",
  };
  const enrolled = enrollAdmin(s, u, configured, new Date().toISOString());
  if (enrolled !== s) {
    if (currentUseSince) return context({ includeAudits: false });
    await saveState(env.DB, s, enrolled);
    Object.assign(s, enrolled);
  }
  const existing = u && s.accounts.find(a => a.userId === actor.userId && a.status === "approved");
  if (existing) {
    actor.role = existing.role;
    actor.groupId = existing.groupId;
    actor.employeeId = existing.employeeId;
    actor.displayName = existing.displayName;
  }
  return {
    s,
    actor,
    db: env.DB,
    adminConfigured:
      !!configured.length ||
      s.accounts.some((a) => a.role === "admin" && a.status === "approved"),
  };
}
// The change snapshots an admin opens, fetched one record at a time.
export async function readAuditDetail(id: string) {
  if (!id) throw new DomainError(400, "请求格式不正确");
  const c = await context({ includeAudits: false });
  if (c.actor.role !== "admin") throw new DomainError(403, "仅服务器管理员可以查看变更详情");
  const detail = await loadAuditDetail(c.db, id);
  if (!detail) throw new DomainError(404, "变更记录不存在");
  return detail;
}
export async function read() {
  const c = await context();
  return serializePublic(
    c.s,
    c.actor,
    new Date().toISOString(),
    c.adminConfigured,
  );
}
export async function readStateRevision(): Promise<StateRevision> {
  if (!env.DB) throw new DomainError(503, "数据库尚未连接，请联系管理员");
  const user = await getChatGPTUser();
  const [meta, accounts] = await env.DB.batch([
    env.DB.prepare("SELECT revision FROM meta WHERE id = 'main'"),
    env.DB.prepare(`SELECT payload FROM accounts
      WHERE json_extract(payload, '$.userId') = ? AND json_extract(payload, '$.status') = 'approved'
      ORDER BY rowid LIMIT 1`).bind(user?.userId ?? null),
  ]);
  const current = meta.results[0] as { revision: number } | undefined;
  const row = accounts.results[0] as { payload: string } | undefined;
  const account = row ? JSON.parse(row.payload) as Account : undefined;
  return {
    revision: current?.revision ?? 0,
    viewer: stateViewer({ userId: user?.userId ?? "",
      role: account?.role ?? (user ? "member" : "visitor"), groupId: account?.groupId ?? "" }),
    now: new Date().toISOString(),
  };
}
export async function act(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin || origin !== new URL(request.url).origin)
    throw new DomainError(403, "请求来源校验失败");
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    throw new DomainError(415, "请使用JSON请求");
  const raw = await request.text();
  if (raw.length > 1200000)
    throw new DomainError(413, "提交内容过大");
  let a: Action;
  try {
    a = JSON.parse(raw);
  } catch {
    throw new DomainError(400, "请求格式不正确");
  }
  if (
    !a ||
    typeof a !== "object" ||
    Array.isArray(a) ||
    typeof a.type !== "string"
  )
    throw new DomainError(400, "请求格式不正确");
  if (raw.length > 300000 && a.type !== "weekly.v3.import")
    throw new DomainError(413, "提交内容过大，请分批导入");
  const scopeEdit = a.type === "weekly.meeting.config" && typeof a.scopeSnapshot === "string";
  // A concurrent write can race the database guard. Re-read and revalidate the
  // original scope and current demands before retrying this form only.
  for (let attempt = 0; ; attempt++) {
    try {
      return await applyAction(a, scopeEdit);
    } catch (error) {
      if (!scopeEdit || !(error instanceof RevisionConflict) || attempt >= 2) throw error;
    }
  }
}

async function applyAction(a: Action, scopeEdit: boolean) {
  // Writes never reload the audit trail; the response carries only what this
  // action recorded, without the change snapshots.
  const c = await context({ includeAudits: false });
  if (!c.actor.userId) throw new DomainError(401, "请先登录");
  if (a.viewer !== undefined && a.viewer !== stateViewer(c.actor))
    throw new DomainError(412, "当前登录身份已变化，请核对数据后重试");
  if (!scopeEdit && a.revision !== c.s.revision)
    throw new DomainError(409, "数据已更新，请刷新后重试");
  if (a.type.startsWith("weekly.v3.")) {
    const legacy = c.s.weeklyPlans.find(p => p.id === a.planId)?.v3;
    if (a.type === "weekly.v3.create" || a.type === "weekly.v3.startIntake" || !legacy || !hasExcelEntries(legacy))
      throw new DomainError(409, "新周已改用在线排期，请刷新后在「每周需求与排期」中设置分配范围");
  }
  const next = mutate(c.s, c.actor, a);
  await saveState(c.db, c.s, next);
  const now = new Date().toISOString();
  const view = (state: State) => serializePublic(state, c.actor, now, c.adminConfigured);
  // Send the entities this write changed, not the whole site.
  return statePatch(
    view(c.s),
    view({ ...next, audits: next.audits.map((x) => ({ ...x, detail: !!x.before, before: "", after: "" })) }),
  );
}
export function errorResponse(e: unknown) {
  if (e instanceof DomainError)
    return Response.json(
      { error: e.message },
      { status: e.status, headers: { "Cache-Control": "no-store" } },
    );
  if (e instanceof RangeError)
    return Response.json({ error: "日期时间格式不正确" }, { status: 400 });
  console.error(
    "Request failed",
    e instanceof Error ? e.message : "Unknown error",
  );
  return Response.json(
    { error: "服务暂时不可用，请稍后重试" },
    { status: 500 },
  );
}
