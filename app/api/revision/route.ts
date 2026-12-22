import { env } from "cloudflare:workers";
import { DomainError } from "@/lib/domain";
import { errorResponse } from "@/lib/server";
export const dynamic = "force-dynamic";
// Idle pages poll this instead of the whole state, and reload only when it moves.
export async function GET() {
  try {
    if (!env.DB) throw new DomainError(503, "数据库尚未连接，请联系管理员");
    const revision = await env.DB.prepare("SELECT revision FROM meta WHERE id='main'").first<number>("revision");
    return Response.json(
      { revision: revision ?? 0, now: new Date().toISOString() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    return errorResponse(e);
  }
}
