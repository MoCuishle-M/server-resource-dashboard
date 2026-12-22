import { errorResponse, readStateRevision } from "@/lib/server";
export const dynamic = "force-dynamic";
// Idle pages poll this instead of the whole state, and reload only when it moves.
export async function GET() {
  try {
    return Response.json(
      await readStateRevision(),
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (e) {
    return errorResponse(e);
  }
}
