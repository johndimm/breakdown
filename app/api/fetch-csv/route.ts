import { NextRequest, NextResponse } from "next/server";

export async function GET(request: NextRequest) {
  const url = request.nextUrl.searchParams.get("url");

  if (!url) {
    return NextResponse.json({ error: "Missing url parameter" }, { status: 400 });
  }

  try {
    const response = await fetch(url, {
      headers: { Accept: "text/csv, text/plain, */*" },
    });

    if (!response.ok) {
      return NextResponse.json(
        { error: `Failed to fetch: ${response.status} ${response.statusText}` },
        { status: response.status }
      );
    }

    // Pass bytes through unchanged so SQLite files survive the proxy.
    const body = await response.arrayBuffer();
    const isSqlite = /\.(db|sqlite3?)(\?|#|$)/i.test(url);
    return new NextResponse(body, {
      headers: { "Content-Type": isSqlite ? "application/octet-stream" : "text/plain; charset=utf-8" },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
