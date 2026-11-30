import { NextRequest, NextResponse } from "next/server";
import mysql from "mysql2/promise";

export async function POST(request: NextRequest) {
  const { host, port, user, password, database, query } = await request.json();

  if (!host || !user || !database || !query) {
    return NextResponse.json(
      { error: "Missing required fields: host, user, database, query" },
      { status: 400 }
    );
  }

  let connection;
  try {
    connection = await mysql.createConnection({
      host,
      port: port || 3306,
      user,
      password: password || "",
      database,
    });

    const [rows] = await connection.execute(query);
    const data = rows as Record<string, unknown>[];

    if (data.length === 0) {
      return new NextResponse("", {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    const headers = Object.keys(data[0]);
    const csvHeader = headers.join(",");
    const csvRows = data.map((row) =>
      headers
        .map((h) => {
          const val = String(row[h] ?? "");
          return val.includes(",") || val.includes('"') || val.includes("\n")
            ? `"${val.replace(/"/g, '""')}"`
            : val;
        })
        .join(",")
    );
    const csv = csvHeader + "\n" + csvRows.join("\n");

    return new NextResponse(csv, {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    if (connection) await connection.end();
  }
}
