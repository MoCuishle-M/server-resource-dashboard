import { readFleetSnapshots } from "@/lib/npu-live";
import { context, errorResponse } from "@/lib/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const { actor, db, s } = await context({ currentUseSince: new Date().toISOString() });
    return Response.json(await readFleetSnapshots(db, s, actor), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
