import { NextRequest, NextResponse } from "next/server";
import { isLocalRun } from "@/lib/local-only";
import { runSql } from "@/lib/sql-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Server databases are queried in place: every request is a SQL query, and
// only its result comes back.
export async function GET(request: NextRequest) {
  return NextResponse.json({ enabled: isLocalRun(request.headers.get("host")) });
}

export async function POST(request: NextRequest) {
  if (!isLocalRun(request.headers.get("host"))) {
    return NextResponse.json({ error: "Database connections work only when Breakdown runs locally" }, { status: 403 });
  }
  // A web page on another site can't send JSON here without a CORS preflight.
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return NextResponse.json({ error: "Expected application/json" }, { status: 415 });
  }
  try {
    const { connection, request: query } = await request.json();
    if (!connection?.host || !connection?.user || !connection?.database || !query?.op) {
      return NextResponse.json({ error: "Host, user, and database are required" }, { status: 400 });
    }
    return NextResponse.json(await runSql(connection, query));
  } catch (err: unknown) {
    const message = (err instanceof Error && (err.message || (err as { code?: string }).code)) || "Database error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
