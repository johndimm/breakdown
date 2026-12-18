// Runs the statements from sql.ts. Server side only.

import mysql from "mysql2/promise";
import pg from "pg";
import * as SQL from "./sql";
import type { Column, ColumnKind, Dataset, Dialect, Selection, Statement } from "./sql";

export interface Connection {
  dialect: Dialect;
  host: string;
  port?: number;
  user: string;
  password?: string;
  database: string;
}

export type SqlRequest =
  | { op: "inspect"; fact: string }
  | { op: "suggest"; fact: string; dimensions: Column[]; limit: number }
  | { op: "summary"; summary: string }
  | { op: "counts"; dataset: Dataset; selection: Selection }
  | { op: "breakdown"; dataset: Dataset; selection: Selection; groupBy: string; orderBy: string; sortDir: string }
  | { op: "totals"; dataset: Dataset; selection: Selection }
  | { op: "detail"; dataset: Dataset; selection: Selection; orderBy: string; sortDir: string; limit: number };

type Cell = string | number | null;

interface Session {
  query(s: Statement): Promise<Cell[][]>;
  describe(s: Statement): Promise<Column[]>;
  queryWithHeader(s: Statement): Promise<{ header: string[]; values: Cell[][] }>;
  close(): Promise<void>;
}

const TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;

function cell(v: unknown): Cell {
  if (v == null) return null;
  if (typeof v === "number" || typeof v === "string") return v;
  if (Buffer.isBuffer(v)) return `0x${v.subarray(0, 32).toString("hex")}`;
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

async function openMysql(c: Connection): Promise<Session> {
  const db = await mysql.createConnection({
    host: c.host,
    port: c.port || 3306,
    user: c.user,
    password: c.password || "",
    database: c.database,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    connectTimeout: CONNECT_TIMEOUT_MS,
  });
  // A connection dropped between queries emits "error"; unheard, it would stop
  // the server. The next query rejects anyway.
  db.on("error", () => {});
  try {
    // MariaDB names this setting differently; the limit is only a safeguard.
    await db.query(`SET SESSION max_execution_time = ${TIMEOUT_MS}`).catch(() => {});
    await db.query("START TRANSACTION READ ONLY");
  } catch (err) {
    await db.end();
    throw err;
  }

  // execute(), not query(): query() substitutes every "?", even in `active?`.
  const run = (s: Statement) => db.execute({ sql: s.sql, rowsAsArray: true }, s.params);

  const kind = (type: number, charset: number, flags: number): ColumnKind => {
    const BINARY_CHARSET = 63;
    if ([1, 2, 3, 8, 9].includes(type)) return "integer";
    if ([0, 246].includes(type)) return "number";
    if ([4, 5].includes(type)) return "inexact";
    if ([7, 10, 11, 12, 13].includes(type)) return "date";
    if (type === 247 || (type === 254 && flags & 256)) return "enum";
    if ([15, 249, 250, 251, 252, 253, 254].includes(type) && charset !== BINARY_CHARSET) return "text";
    return "other";
  };

  return {
    async query(s) {
      const [rows] = await run(s);
      return (rows as unknown as unknown[][]).map((r) => r.map(cell));
    },
    async describe(s) {
      const [, fields] = await run(s);
      return fields.map((f) => ({
        name: f.name,
        kind: kind(Number(f.columnType), Number((f as { characterSet?: number }).characterSet), Number(f.flags)),
      }));
    },
    async queryWithHeader(s) {
      const [rows, fields] = await run(s);
      return { header: fields.map((f) => f.name), values: (rows as unknown as unknown[][]).map((r) => r.map(cell)) };
    },
    close: () => db.end(),
  };
}

async function openPostgres(c: Connection): Promise<Session> {
  const db = new pg.Client({
    host: c.host,
    port: c.port || 5432,
    user: c.user,
    password: c.password || "",
    database: c.database,
    statement_timeout: TIMEOUT_MS,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    // Keep every value as the text Postgres sent, so filters match exactly.
    types: { getTypeParser: () => (v: string) => v },
  });
  db.on("error", () => {}); // as for MySQL
  await db.connect();
  try {
    await db.query("BEGIN READ ONLY");
  } catch (err) {
    await db.end();
    throw err;
  }

  // The extended protocol refuses a second statement ("...; COMMIT; DROP ...").
  const run = (s: Statement) => {
    const config = { text: s.sql, values: s.params, rowMode: "array" as const, queryMode: "extended" };
    return db.query(config);
  };

  return {
    async query(s) {
      return (await run(s)).rows.map((r) => r.map(cell));
    },
    async describe(s) {
      const { fields } = await run(s);
      const ids = Array.from(new Set(fields.map((f) => f.dataTypeID)));
      const types = await run({
        sql: "SELECT oid::text, typcategory, typname FROM pg_type WHERE oid::text = ANY(string_to_array($1, ','))",
        params: [ids.join(",")],
      });
      const byId = new Map<string, ColumnKind>();
      for (const [oid, category, name] of types.rows as string[][]) {
        let kind: ColumnKind = "other";
        if (category === "S") kind = "text";
        else if (category === "E") kind = "enum";
        else if (category === "B") kind = "boolean";
        else if (category === "D") kind = "date";
        else if (["int2", "int4", "int8"].includes(name)) kind = "integer";
        else if (["float4", "float8"].includes(name)) kind = "inexact";
        else if (name === "numeric") kind = "number";
        byId.set(oid, kind);
      }
      return fields.map((f) => ({ name: f.name, kind: byId.get(String(f.dataTypeID)) ?? "other" }));
    },
    async queryWithHeader(s) {
      const result = await run(s);
      return { header: result.fields.map((f) => f.name), values: result.rows.map((r) => r.map(cell)) };
    },
    close: () => db.end(),
  };
}

const num = (v: Cell) => (v == null ? null : Number(v));

/**
 * The dimensions, in the given priority order, that fit within the limit in
 * the sample. A batch that doesn't fit is halved.
 */
async function suggest(db: Session, d: Dialect, fact: string, dims: Column[], limit: number) {
  const kept: Column[] = [];
  let groups = 0;
  const take = async (batch: Column[]): Promise<void> => {
    if (!batch.length) return;
    const n = Number((await db.query(SQL.groupCountSql(d, fact, [...kept, ...batch], limit)))[0][0]);
    if (n <= limit) {
      kept.push(...batch);
      groups = n;
    } else if (batch.length > 1) {
      const mid = Math.ceil(batch.length / 2);
      await take(batch.slice(0, mid));
      await take(batch.slice(mid));
    }
  };
  await take(dims);
  return { dimensions: kept.map((c) => c.name), groups };
}

async function handle(db: Session, d: Dialect, req: SqlRequest) {
  switch (req.op) {
    case "inspect": {
      const columns = await db.describe(SQL.columnsSql(d, req.fact));
      const groupable = columns.filter((c) => c.kind !== "other");
      const row = (await db.query(SQL.profileSql(d, req.fact, groupable)))[0];
      const distinct: Record<string, number> = {};
      groupable.forEach((c, i) => (distinct[c.name] = Number(row[i + 1])));
      return { columns, distinct, sampled: Number(row[0]) };
    }
    case "suggest":
      return suggest(db, d, req.fact, req.dimensions, req.limit);
    case "summary":
      try {
        return { found: true, ...SQL.readSummaryColumns(await db.describe(SQL.summaryColumnsSql(d, req.summary))) };
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "ER_NO_SUCH_TABLE" || code === "42P01") return { found: false };
        throw err;
      }
    case "counts": {
      const row = (await db.query(SQL.countsSql(d, req.dataset, req.selection)))[0];
      const counts: Record<string, number> = {};
      req.dataset.dimensions.forEach((c, i) => (counts[c.name] = Number(row[i])));
      return { counts };
    }
    case "breakdown": {
      const values = await db.query(SQL.breakdownSql(d, req.dataset, req.selection, req.groupBy, req.orderBy, req.sortDir));
      return { values: values.map(([g, ...rest]) => [g == null ? "" : String(g), ...rest.map(num)]) };
    }
    case "totals":
      return { values: (await db.query(SQL.totalsSql(d, req.dataset, req.selection)))[0].map(num) };
    case "detail":
      return db.queryWithHeader(SQL.detailSql(d, req.dataset, req.selection, req.orderBy, req.sortDir, req.limit));
    default:
      throw new Error("Unknown operation");
  }
}

/** One read-only transaction per request. */
export async function runSql(connection: Connection, req: SqlRequest) {
  const { dialect } = connection;
  if (dialect !== "mysql" && dialect !== "postgres") throw new Error("Unknown database type");
  const db = dialect === "mysql" ? await openMysql(connection) : await openPostgres(connection);
  try {
    return await handle(db, dialect, req);
  } finally {
    await db.close();
  }
}
