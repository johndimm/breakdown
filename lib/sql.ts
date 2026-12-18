// Every SQL statement for server databases (MySQL and Postgres). Nothing here
// connects to a database: the API route runs the statements, and the browser
// uses buildSummarySql() to show the script that the user runs.
//
// As in db/stored_procedures.sql, the display queries run on the summary table
// and detail runs on the fact table.

export type Dialect = "mysql" | "postgres";
/**
 * text: blanks are '' or NULL. inexact: can't be compared with "=" to its own
 * text (floats). other: can't be grouped (json, blobs, arrays).
 */
export type ColumnKind = "text" | "enum" | "number" | "integer" | "inexact" | "date" | "boolean" | "other";
export type Agg = "SUM" | "AVG";

export interface Column {
  name: string;
  kind: ColumnKind;
}

export interface Measure {
  name: string;
  agg: Agg;
  /** The fact column's kind (not needed to read a summary). */
  kind?: ColumnKind;
}

/** What to query: a fact table (or query), and optionally a summary of it. */
export interface Dataset {
  fact: string;
  summary: string | null;
  dimensions: Column[];
  measures: Measure[];
}

export interface Selection {
  filters: Record<string, string>;
  search: string;
}

export interface Statement {
  sql: string;
  params: string[];
}

export const SAMPLE_ROWS = 100_000;
export const MAX_GROUPS = 2000; // same limit as the breakdown stored procedure
export const MAX_DETAIL_ROWS = 10_000;

const ROWS = "__rows";
const SUM_SUFFIX = "__sum";
const CNT_SUFFIX = "__cnt";

export function quote(dialect: Dialect, name: string): string {
  // A line break could end a comment in the script that the user runs.
  if (!name || /[\u0000-\u001f]/.test(name)) throw new Error(`Invalid name: ${JSON.stringify(name)}`);
  return dialect === "mysql" ? `\`${name.replace(/`/g, "``")}\`` : `"${name.replace(/"/g, '""')}"`;
}

/** "table" or "schema.table". */
export function tableName(dialect: Dialect, name: string): string {
  return name.trim().split(".").map((part) => quote(dialect, part)).join(".");
}

export function isQuery(fact: string): boolean {
  return /^\s*(select|with)\s/i.test(fact);
}

function factFrom(dialect: Dialect, fact: string): string {
  if (!isQuery(fact)) return tableName(dialect, fact);
  // The line breaks keep a trailing "--" comment from hiding the parenthesis.
  return `(\n${fact.trim().replace(/;+$/, "")}\n) fact`;
}

function sampleFrom(dialect: Dialect, fact: string): string {
  return `(SELECT * FROM ${factFrom(dialect, fact)} LIMIT ${SAMPLE_ROWS}) sample`;
}

/** A column to SUM. Postgres sums a real as a real, with about 6 digits. */
function summable(dialect: Dialect, m: Measure): string {
  const col = quote(dialect, m.name);
  return dialect === "postgres" && m.kind === "inexact" ? `CAST(${col} AS DOUBLE PRECISION)` : col;
}

const asText = (dialect: Dialect, expr: string) => `CAST(${expr} AS ${dialect === "mysql" ? "CHAR" : "TEXT"})`;

/** NULL and '' are both shown as (blank). */
function groupExpr(dialect: Dialect, c: Column): string {
  return c.kind === "text" ? `COALESCE(${quote(dialect, c.name)}, '')` : quote(dialect, c.name);
}

function distinctExpr(dialect: Dialect, c: Column): string {
  const g = groupExpr(dialect, c);
  if (c.kind === "text") return `COUNT(DISTINCT ${g})`;
  // COUNT(DISTINCT) skips NULL, but (blank) is a value you can select.
  return `COUNT(DISTINCT ${g}) + COALESCE(MAX(CASE WHEN ${g} IS NULL THEN 1 ELSE 0 END), 0)`;
}

// ---------- looking at the fact table ----------

export function columnsSql(dialect: Dialect, fact: string): Statement {
  return { sql: `SELECT * FROM ${factFrom(dialect, fact)} LIMIT 0`, params: [] };
}

export function summaryColumnsSql(dialect: Dialect, summary: string): Statement {
  return { sql: `SELECT * FROM ${tableName(dialect, summary)} LIMIT 0`, params: [] };
}

export function profileSql(dialect: Dialect, fact: string, columns: Column[]): Statement {
  const parts = ["COUNT(*)", ...columns.map((c) => distinctExpr(dialect, c))].map((e, i) => `${e} AS p${i}`);
  return { sql: `SELECT ${parts.join(", ")} FROM ${sampleFrom(dialect, fact)}`, params: [] };
}

export function groupCountSql(dialect: Dialect, fact: string, dims: Column[], limit: number): Statement {
  const cols = dims.map((d, i) => `${quote(dialect, d.name)} AS d${i}`).join(", ");
  return {
    sql: `SELECT COUNT(*) AS n FROM (SELECT DISTINCT ${cols} FROM ${sampleFrom(dialect, fact)} LIMIT ${Math.floor(limit) + 1}) combos`,
    params: [],
  };
}

// ---------- the summary table ----------

export function defaultSummaryName(fact: string): string {
  if (!isQuery(fact)) return `${fact.trim()}_summary`;
  let h = 0;
  for (const ch of fact.trim()) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
  return `breakdown_${h.toString(36)}_summary`;
}

/**
 * The script for the user to run. The column names describe the table, so no
 * other metadata is needed to use it later:
 *   a dimension keeps its name, a SUM measure m is m__sum, an AVG measure m is
 *   m__sum and m__cnt (averages can't be re-averaged), and __rows is the count.
 */
export function buildSummarySql(
  dialect: Dialect,
  fact: string,
  summary: string,
  dims: Column[],
  measures: Measure[]
): string {
  if (!dims.length) throw new Error("Choose at least one dimension.");
  const maxName = dialect === "mysql" ? 64 : 63;
  for (const part of summary.trim().split(".")) {
    if (part.length > maxName) throw new Error(`The summary table name is longer than ${maxName} characters.`);
  }
  const alias = (name: string) => {
    // Postgres would truncate silently, so the column would not be recognized.
    if (name.length > maxName) throw new Error(`"${name}" is too long for a column name. Rename the column in a query.`);
    return quote(dialect, name);
  };

  const select = dims.map((d) => quote(dialect, d.name));
  for (const m of measures) {
    const col = quote(dialect, m.name);
    select.push(`SUM(${summable(dialect, m)}) AS ${alias(m.name + SUM_SUFFIX)}`);
    if (m.agg === "AVG") select.push(`COUNT(${col}) AS ${alias(m.name + CNT_SUFFIX)}`);
  }
  select.push(`COUNT(*) AS ${alias(ROWS)}`);

  const table = tableName(dialect, summary);
  return [
    `-- Breakdown summary table. This can take a long time on a large table.`,
    `-- To rebuild it later, first run: DROP TABLE ${table};`,
    `CREATE TABLE ${table} AS`,
    `SELECT`,
    select.map((s) => `  ${s}`).join(",\n"),
    `FROM ${factFrom(dialect, fact)}`,
    `GROUP BY`,
    dims.map((d) => `  ${quote(dialect, d.name)}`).join(",\n") + ";",
    dialect === "postgres" ? `ANALYZE ${table};` : `ANALYZE TABLE ${table};`,
    ``,
  ].join("\n");
}

/** Recover the dimensions and measures from a summary table's columns. */
export function readSummaryColumns(columns: Column[]): { dimensions: Column[]; measures: Measure[] } {
  const names = new Set(columns.map((c) => c.name));
  if (!names.has(ROWS)) {
    throw new Error(
      "A table with the summary's name already exists, but it has no __rows column, so its counts can't be trusted. Type another summary table name."
    );
  }
  const dimensions: Column[] = [];
  const measures: Measure[] = [];
  for (const c of columns) {
    if (c.name === ROWS) continue;
    if (c.name.endsWith(CNT_SUFFIX) && names.has(c.name.slice(0, -CNT_SUFFIX.length) + SUM_SUFFIX)) continue;
    if (c.name.endsWith(SUM_SUFFIX)) {
      const name = c.name.slice(0, -SUM_SUFFIX.length);
      measures.push({ name, agg: names.has(name + CNT_SUFFIX) ? "AVG" : "SUM" });
    } else {
      dimensions.push(c);
    }
  }
  return { dimensions, measures };
}

// ---------- display queries ----------

function displayFrom(dialect: Dialect, ds: Dataset): string {
  return ds.summary ? tableName(dialect, ds.summary) : factFrom(dialect, ds.fact);
}

function countExpr(dialect: Dialect, ds: Dataset): string {
  return ds.summary ? `COALESCE(SUM(${quote(dialect, ROWS)}), 0)` : "COUNT(*)";
}

function measureExpr(dialect: Dialect, ds: Dataset, m: Measure): string {
  const col = (suffix: string) => quote(dialect, ds.summary ? m.name + suffix : m.name);
  const sum = `SUM(${ds.summary ? col(SUM_SUFFIX) : summable(dialect, m)})`;
  if (m.agg !== "AVG") return sum;
  const n = ds.summary ? `SUM(${col(CNT_SUFFIX)})` : `COUNT(${col("")})`;
  // 1e0 makes MySQL divide as doubles; DECIMAL division keeps only 4 more digits.
  return `${sum} * 1e0 / NULLIF(${n}, 0)`;
}

function whereClause(dialect: Dialect, ds: Dataset, sel: Selection): Statement {
  const params: string[] = [];
  const bind = (v: string) => {
    params.push(v);
    return dialect === "mysql" ? "?" : `$${params.length}`;
  };
  const parts: string[] = [];
  for (const [name, value] of Object.entries(sel.filters)) {
    const dim = ds.dimensions.find((d) => d.name === name);
    if (!dim) throw new Error(`Not a dimension: ${name}`);
    const col = quote(dialect, name);
    if (value === "") {
      parts.push(dim.kind === "text" ? `(${col} IS NULL OR ${col} = '')` : `${col} IS NULL`);
    } else if (dim.kind === "inexact") {
      parts.push(`${asText(dialect, col)} = ${bind(value)}`);
    } else {
      // A plain comparison, so that detail can use the fact table's indexes.
      parts.push(`${col} = ${bind(value)}`);
    }
  }
  if (sel.search) {
    // Only dimensions, so that searching doesn't scan the fact table.
    const like = dialect === "mysql" ? "LIKE" : "ILIKE";
    const any = ds.dimensions
      .filter((d) => d.kind === "text" || d.kind === "enum")
      .map((d) => `${asText(dialect, quote(dialect, d.name))} ${like} ${bind(`%${sel.search}%`)}`);
    parts.push(any.length ? `(${any.join(" OR ")})` : "1 = 0");
  }
  return { sql: parts.length ? ` WHERE ${parts.join(" AND ")}` : "", params };
}

export function countsSql(dialect: Dialect, ds: Dataset, sel: Selection): Statement {
  const w = whereClause(dialect, ds, sel);
  const parts = ds.dimensions.map((d, i) => `${distinctExpr(dialect, d)} AS c${i}`);
  return { sql: `SELECT ${parts.join(", ")} FROM ${displayFrom(dialect, ds)}${w.sql}`, params: w.params };
}

export function breakdownSql(
  dialect: Dialect,
  ds: Dataset,
  sel: Selection,
  groupBy: string,
  orderBy: string,
  sortDir: string
): Statement {
  const dim = ds.dimensions.find((d) => d.name === groupBy);
  if (!dim) throw new Error(`Not a dimension: ${groupBy}`);
  const w = whereClause(dialect, ds, sel);
  const g = groupExpr(dialect, dim);
  const count = countExpr(dialect, ds);
  const aggs = ds.measures.map((m) => measureExpr(dialect, ds, m));
  const dir = sortDir === "ASC" ? "ASC" : "DESC";
  const at = ds.measures.findIndex((m) => m.name === orderBy);
  const key = orderBy === "1" || orderBy === groupBy ? "g_" : at >= 0 ? `m${at}` : "n_";
  // Blanks go last in both databases and in both directions.
  const blank = key === "g_" && dim.kind === "text" ? `g_ = ''` : `${key} IS NULL`;
  const order = [`CASE WHEN ${blank} THEN 1 ELSE 0 END`, `${key} ${dir}`];
  if (key !== "n_") order.push("n_ DESC");
  if (key !== "g_") order.push("g_");

  const names = [...aggs.map((_, i) => `m${i}`), "n_"];
  const select = [`${g} AS g_`, ...[...aggs, count].map((a, i) => `${a} AS ${names[i]}`)];
  // Group in a subquery, and sort and format outside it: MySQL's
  // ONLY_FULL_GROUP_BY rejects the group expression inside a CAST or CASE.
  return {
    sql: `SELECT ${[asText(dialect, "g_"), ...names].join(", ")} FROM (SELECT ${select.join(", ")} FROM ${displayFrom(dialect, ds)}${w.sql} GROUP BY 1) grouped ORDER BY ${order.join(", ")} LIMIT ${MAX_GROUPS}`,
    params: w.params,
  };
}

export function totalsSql(dialect: Dialect, ds: Dataset, sel: Selection): Statement {
  const w = whereClause(dialect, ds, sel);
  const select = [...ds.measures.map((m, i) => `${measureExpr(dialect, ds, m)} AS m${i}`), `${countExpr(dialect, ds)} AS n_`];
  return { sql: `SELECT ${select.join(", ")} FROM ${displayFrom(dialect, ds)}${w.sql}`, params: w.params };
}

export function detailSql(
  dialect: Dialect,
  ds: Dataset,
  sel: Selection,
  orderBy: string,
  sortDir: string,
  limit: number
): Statement {
  const w = whereClause(dialect, ds, sel);
  const order = orderBy ? ` ORDER BY ${quote(dialect, orderBy)} ${sortDir === "ASC" ? "ASC" : "DESC"}` : "";
  const n = Math.min(MAX_DETAIL_ROWS, Math.max(1, Math.floor(Number(limit)) || 100));
  return { sql: `SELECT * FROM ${factFrom(dialect, ds.fact)}${w.sql}${order} LIMIT ${n}`, params: w.params };
}
