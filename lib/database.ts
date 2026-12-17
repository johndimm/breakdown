import { analyzeDataset, binIndex } from "dataset-reader";
import type { Analysis, AnalyzedColumn } from "dataset-reader";

export interface ColumnInfo {
  name: string;
  type: "TEXT" | "REAL";
}

export interface Transform {
  type: "split" | "parse" | "detect" | "exclude" | "derive";
  description: string;
  columns: string[];
}

export interface DatasetMeta {
  dimensions: string[];
  measures: string[];
  measureAgg: Record<string, "SUM" | "AVG">;
  columns: ColumnInfo[];
  /** List-valued dimensions. Each has a virtual "<name>_etc" companion. */
  multiValueColumns: Set<string>;
  urlColumns: Record<string, "image" | "link">;
  transforms: Transform[];
  /** Dimensions whose values have a natural order (years, ranges, months). */
  ordinal: Set<string>;
  /** Ordinal dimensions whose values are numbers stored as text. */
  numericDims: Set<string>;
  /** Range dimensions sort by a hidden bin-index column. */
  sortKeys: Record<string, string>;
  /** Dimensions with an "All" member (pre-aggregated cubes). */
  rollups: Record<string, string>;
  /** Display names, e.g. "runtime (min)". */
  labels: Record<string, string>;
}

export type Filters = Record<string, string>;

interface ExecResult {
  columns: string[];
  values: (string | number | null)[][];
}

let wasmBasePath = "";

export function setWasmBasePath(path: string) {
  wasmBasePath = path.endsWith("/") ? path : path + "/";
}

export function getWasmUrl() {
  return `${wasmBasePath}sql-wasm.wasm`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sqlPromise: Promise<any> | null = null;

async function getSqlJs() {
  if (!sqlPromise) {
    sqlPromise = import("sql.js").then((mod) => {
      const initSqlJs = mod.default;
      return initSqlJs({
        locateFile: () => getWasmUrl(),
      });
    });
  }
  return sqlPromise;
}

const q = (name: string) => `"${String(name).replace(/"/g, '""')}"`;
const lit = (v: string) => `'${String(v).replace(/'/g, "''")}'`;
const listTable = (dim: string) => q(`list__${dim}`);

export const ETC = "_etc";

// Range dimensions are made for at most this many measures (the first ones).
const MAX_RANGE_DIMS = 6;

export function baseOf(dim: string): string {
  return dim.endsWith(ETC) ? dim.slice(0, -ETC.length) : dim;
}

export class BreakdownDatabase {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private db: any = null;
  private _meta: DatasetMeta | null = null;
  private _viewSql: string | null = null;
  private _analysis: Analysis | null = null;

  get meta(): DatasetMeta | null {
    return this._meta;
  }

  get analysis(): Analysis | null {
    return this._analysis;
  }

  get viewSql(): string | null {
    return this._viewSql;
  }

  set viewSql(sql: string | null) {
    this._viewSql = sql;
  }

  private exec(sql: string): ExecResult[] {
    return this.db.exec(sql);
  }

  private isList(dim: string): boolean {
    return !!this._meta && this._meta.multiValueColumns.has(baseOf(dim));
  }

  private isEtc(dim: string): boolean {
    return dim.endsWith(ETC) && this.isList(dim);
  }

  /**
   * Load rows (string values) after running the shared column analysis.
   */
  async loadRows(rows: Record<string, string>[], options: { imageBaseUrl?: string; viewSql?: string } = {}) {
    if (rows.length === 0) throw new Error("No rows found");
    const analysis = analyzeDataset(rows, { imageBaseUrl: options.imageBaseUrl });
    this._analysis = analysis;
    this._viewSql = options.viewSql || null;

    const SQL = await getSqlJs();
    this.db = new SQL.Database();

    const cols = analysis.columns.filter((c) => c.role !== "hidden");
    const columns: ColumnInfo[] = [];
    const labels: Record<string, string> = {};
    const measureAgg: Record<string, "SUM" | "AVG"> = {};
    const urlColumns: Record<string, "image" | "link"> = {};
    const ordinal = new Set<string>();
    const numericDims = new Set<string>();
    const sortKeys: Record<string, string> = {};
    const rollups: Record<string, string> = {};
    const lists = new Set<string>();
    const scored: { name: string; score: number }[] = [];
    const measures: string[] = [];
    const transforms: Transform[] = [...(analysis.transforms as Transform[])];

    const unitLabel = (c: AnalyzedColumn) => {
      const base = c.name;
      if (!c.unit) return base;
      if (c.unit.startsWith("/")) return `${base} (${c.unit.slice(1)} max)`;
      return `${base} (${c.unit})`;
    };

    // Columns stored in the table, in a fixed order.
    const stored: { name: string; type: "TEXT" | "REAL" | "INTEGER"; get: (i: number) => string | number | null }[] = [];

    let rangeCount = 0;
    for (const c of cols) {
      const isMeasure = c.role === "measure";
      stored.push({
        name: c.name,
        type: isMeasure ? "REAL" : "TEXT",
        get: (i) => {
          const v = analysis.rows[i][c.name];
          if (isMeasure) return v == null || v === "" ? null : Number(v);
          return v == null ? "" : String(v);
        },
      });
      columns.push({ name: c.name, type: isMeasure ? "REAL" : "TEXT" });

      if (c.kind === "image" || c.kind === "link") urlColumns[c.name] = c.kind;
      if (c.role === "dimension") {
        scored.push({ name: c.name, score: c.score ?? 0 });
        if (c.ordinal) ordinal.add(c.name);
        if (c.ordinal && c.kind !== "year" && c.derived !== "month") numericDims.add(c.name);
        if (c.rollup) rollups[c.name] = c.rollup;
        if (c.kind === "list") lists.add(c.name);
      }
      if (isMeasure || c.alsoMeasure) {
        measures.push(c.name);
        measureAgg[c.name] = (c.agg as "SUM" | "AVG") || "AVG";
        labels[c.name] = unitLabel(c);
      }
      // Numeric measures also get a range dimension for grouping.
      if (isMeasure && c.bins && (c.cardinality ?? 0) >= 15 && rangeCount++ < MAX_RANGE_DIMS) {
        const bins = c.bins;
        const rName = `${c.name}_range`;
        const sName = `${rName}__sort`;
        stored.push({
          name: rName,
          type: "TEXT",
          get: (i) => {
            const idx = binIndex(bins, analysis.rows[i][c.name] as number | null);
            return idx < 0 ? "" : bins.labels[idx];
          },
        });
        stored.push({
          name: sName,
          type: "INTEGER",
          get: (i) => binIndex(bins, analysis.rows[i][c.name] as number | null),
        });
        columns.push({ name: rName, type: "TEXT" });
        ordinal.add(rName);
        sortKeys[rName] = sName;
        labels[rName] = c.unit && !c.unit.startsWith("/") ? `${c.name} range (${c.unit})` : `${c.name} range`;
        scored.push({ name: rName, score: Math.min(0.3, (c.score ?? 0.3)) });
      }
    }

    if (measures.length > 0) {
      const rangeDims = scored.filter((s) => s.name.endsWith("_range")).map((s) => s.name);
      if (rangeDims.length) {
        transforms.push({ type: "derive", description: `Bucketed numbers into ranges: ${rangeDims.join(", ")}`, columns: rangeDims });
      }
    }

    // Create and fill the table
    this.db.run(`CREATE TABLE data (${stored.map((s) => `${q(s.name)} ${s.type}`).join(", ")})`);
    const stmt = this.db.prepare(`INSERT INTO data VALUES (${stored.map(() => "?").join(", ")})`);
    this.db.run("BEGIN TRANSACTION");
    const N = analysis.rows.length;
    for (let i = 0; i < N; i++) {
      stmt.run(stored.map((s) => s.get(i)));
    }
    stmt.free();

    // List side tables: one row per (row, item)
    for (const dim of lists) {
      this.db.run(`CREATE TABLE ${listTable(dim)} (rid INTEGER, v TEXT)`);
      const ls = this.db.prepare(`INSERT INTO ${listTable(dim)} VALUES (?, ?)`);
      for (let i = 0; i < N; i++) {
        const cell = String(analysis.rows[i][dim] ?? "");
        if (!cell) continue;
        for (const item of cell.split(", ")) if (item) ls.run([i + 1, item]);
      }
      ls.free();
    }
    this.db.run("COMMIT");

    for (const s of scored) {
      if (!lists.has(s.name)) this.db.run(`CREATE INDEX ${q("idx_" + s.name)} ON data (${q(s.name)})`);
    }
    for (const dim of lists) {
      this.db.run(`CREATE INDEX ${q("idx_lv_" + dim)} ON ${listTable(dim)} (v, rid)`);
      this.db.run(`CREATE INDEX ${q("idx_lr_" + dim)} ON ${listTable(dim)} (rid)`);
    }

    // Dimension order: best first; each list is followed by its _etc companion.
    scored.sort((a, b) => b.score - a.score);
    const dimensions: string[] = [];
    for (const s of scored) {
      dimensions.push(s.name);
      if (lists.has(s.name)) dimensions.push(s.name + ETC);
    }

    measures.push("count");
    measureAgg["count"] = "SUM";

    this._meta = {
      dimensions,
      measures,
      measureAgg,
      columns,
      multiValueColumns: lists,
      urlColumns,
      transforms,
      ordinal,
      numericDims,
      sortKeys,
      rollups,
      labels,
    };
  }

  // ---------- WHERE clauses ----------

  private filterPredicate(dim: string, value: string): string {
    if (this.isList(dim)) {
      return `data.rowid IN (SELECT rid FROM ${listTable(baseOf(dim))} WHERE v = ${lit(value)})`;
    }
    if (value === "") return `(${q(dim)} = '' OR ${q(dim)} IS NULL)`;
    return `${q(dim)} = ${lit(value)}`;
  }

  searchPredicate(search: string): string {
    if (!search || !this._meta) return "";
    const esc = search.replace(/'/g, "''");
    const textCols = this._meta.columns.filter((c) => c.type === "TEXT" && !c.name.endsWith("__sort"));
    const parts = textCols.map((c) => `${q(c.name)} LIKE '%${esc}%'`);
    return parts.length ? `(${parts.join(" OR ")})` : "";
  }

  /**
   * Build the WHERE clause for the current selection.
   * Rollup dimensions ("All") are pinned to their rollup value unless the user
   * selected a value or the dimension is being grouped/counted (then the
   * rollup row is excluded so totals are not double counted).
   */
  where(filters: Filters, search = "", groupBy: string | null = null, skipDim: string | null = null): string {
    const parts: string[] = [];
    for (const [dim, val] of Object.entries(filters)) {
      if (dim === skipDim) continue;
      parts.push(this.filterPredicate(dim, val));
    }
    const rollups = this._meta?.rollups || {};
    for (const [dim, val] of Object.entries(rollups)) {
      if (filters[dim] != null) continue;
      if (dim === groupBy) parts.push(`${q(dim)} <> ${lit(val)}`);
      else parts.push(`${q(dim)} = ${lit(val)}`);
    }
    const sp = this.searchPredicate(search);
    if (sp) parts.push(sp);
    return parts.join(" AND ");
  }

  private selectedListValues(dim: string, filters: Filters): string[] {
    const base = baseOf(dim);
    return [filters[base], filters[base + ETC]].filter((v): v is string => v != null);
  }

  // ---------- queries ----------

  /** Number of distinct values of each dimension within the selection. */
  queryCounts(dimensions: string[], filters: Filters, search = ""): Record<string, number> {
    if (!this.db || dimensions.length === 0) return {};
    const parts = dimensions.map((d, i) => {
      const w = this.where(filters, search, d);
      const W = w ? ` WHERE ${w}` : "";
      if (this.isList(d)) {
        const exclude = this.isEtc(d) ? this.selectedListValues(d, filters) : [];
        const ex = exclude.length ? ` AND l.v NOT IN (${exclude.map(lit).join(", ")})` : "";
        return `(SELECT COUNT(DISTINCT l.v) FROM ${listTable(baseOf(d))} l WHERE l.rid IN (SELECT data.rowid FROM data${W})${ex}) AS c${i}`;
      }
      return `(SELECT COUNT(DISTINCT ${q(d)}) FROM data${W}) AS c${i}`;
    });
    const result = this.exec(`SELECT ${parts.join(", ")}`);
    const counts: Record<string, number> = {};
    if (!result.length) return counts;
    dimensions.forEach((d, i) => {
      counts[d] = Number(result[0].values[0][i]) || 0;
    });
    return counts;
  }

  private aggExpr(m: string): string {
    const agg = this._meta?.measureAgg[m] || "SUM";
    // Ordinal dimensions that double as measures are stored as text.
    const col = this._meta?.numericDims.has(m) ? `CAST(NULLIF(${q(m)}, '') AS REAL)` : q(m);
    return `${agg}(${col})`;
  }

  breakdown(
    groupBy: string,
    aggregates: string[],
    filters: Filters,
    search: string,
    orderBy: string,
    sortDir: string
  ): Record<string, string | number>[] {
    if (!this.db || !this._meta) return [];
    const w = this.where(filters, search, groupBy);
    const aggParts = aggregates.map((a) => `${this.aggExpr(a)} AS ${q(a)}`);
    const meta = this._meta;

    let sortExpr: string;
    if (meta.sortKeys[groupBy]) sortExpr = `MIN(${q(meta.sortKeys[groupBy])})`;
    else if (meta.numericDims.has(groupBy)) sortExpr = `CAST(g AS REAL)`;
    else sortExpr = `g`;

    let order: string;
    if (orderBy === "1" || orderBy === groupBy) order = `${sortExpr} ${sortDir}`;
    else if (orderBy === "count" || !aggregates.includes(orderBy)) order = `"count" ${sortDir}`;
    else order = `${q(orderBy)} ${sortDir}`;

    let sql: string;
    if (this.isList(groupBy)) {
      const exclude = this.isEtc(groupBy) ? this.selectedListValues(groupBy, filters) : [];
      const ex = exclude.length ? `l.v NOT IN (${exclude.map(lit).join(", ")})` : "";
      const where = [w, ex].filter(Boolean).join(" AND ");
      sql = `SELECT l.v AS g, ${[...aggParts, `COUNT(*) AS "count"`].join(", ")}
             FROM data JOIN ${listTable(baseOf(groupBy))} l ON l.rid = data.rowid
             ${where ? `WHERE ${where}` : ""} GROUP BY l.v ORDER BY ${order}, "count" DESC`;
    } else {
      sql = `SELECT ${q(groupBy)} AS g, ${[...aggParts, `COUNT(*) AS "count"`].join(", ")}
             FROM data ${w ? `WHERE ${w}` : ""} GROUP BY ${q(groupBy)}
             ORDER BY (g IS NULL OR g = '') ASC, ${order}, "count" DESC`;
    }
    const result = this.exec(sql);
    if (!result.length) return [];
    const cols = result[0].columns;
    return result[0].values.map((row) => {
      const obj: Record<string, string | number> = {};
      cols.forEach((c, i) => {
        obj[c === "g" ? groupBy : c] = (row[i] ?? "") as string | number;
      });
      return obj;
    });
  }

  /** True totals for the selection (AVG is weighted by rows, not by groups). */
  totals(aggregates: string[], filters: Filters, search: string, groupBy: string | null): Record<string, number | null> {
    if (!this.db) return {};
    const w = this.where(filters, search, groupBy);
    const parts = [...aggregates.map((a) => `${this.aggExpr(a)} AS ${q(a)}`), `COUNT(*) AS "count"`];
    const result = this.exec(`SELECT ${parts.join(", ")} FROM data ${w ? `WHERE ${w}` : ""}`);
    const out: Record<string, number | null> = {};
    if (!result.length) return out;
    result[0].columns.forEach((c, i) => {
      const v = result[0].values[0][i];
      out[c] = v == null ? null : Number(v);
    });
    return out;
  }

  /** Columns shown in detail tables (no helper columns). */
  detailColumns(): string[] {
    if (!this._meta) return [];
    return this._meta.columns.map((c) => c.name).filter((n) => !n.endsWith("__sort") && !n.endsWith("_range"));
  }

  getDetail(
    filters: Filters,
    search: string,
    orderBy: string,
    sortDir: string,
    limit: number
  ): { header: string[]; rows: Record<string, string | number>[] } {
    if (!this.db || !this._meta) return { header: [], rows: [] };
    const header = this.detailColumns();
    const w = this.where(filters, search, null);
    const orderClause = orderBy && header.includes(orderBy) ? ` ORDER BY ${q(orderBy)} ${sortDir}` : "";
    const sql = `SELECT ${header.map(q).join(", ")} FROM data${w ? ` WHERE ${w}` : ""}${orderClause} LIMIT ${limit}`;
    const result = this.exec(sql);
    if (!result.length) return { header, rows: [] };
    return {
      header,
      rows: result[0].values.map((row) => {
        const obj: Record<string, string | number> = {};
        header.forEach((col, i) => {
          obj[col] = (row[i] ?? "") as string | number;
        });
        return obj;
      }),
    };
  }

  /** Values of a dimension in display order (used by the ◀ ▶ arrows). */
  getDistinctValues(dim: string, filters: Filters, search = ""): string[] {
    if (!this.db) return [];
    return this.breakdown(dim, [], filters, search, "1", "ASC").map((r) => String(r[dim] ?? ""));
  }

  getTotalRows(filters: Filters = {}, search = ""): number {
    if (!this.db) return 0;
    const w = this.where(filters, search, null);
    const result = this.exec(`SELECT COUNT(*) FROM data${w ? ` WHERE ${w}` : ""}`);
    if (!result.length) return 0;
    return Number(result[0].values[0][0]);
  }

  getAllCardinalities(): Record<string, number> {
    if (!this.db || !this._meta) return {};
    const cols = this._meta.columns.map((c) => c.name);
    const selects = cols.map((c) => `COUNT(DISTINCT ${q(c)}) as ${q(c)}`).join(", ");
    const result = this.exec(`SELECT ${selects} FROM data`);
    const counts: Record<string, number> = {};
    if (!result.length) return counts;
    result[0].columns.forEach((col, i) => {
      counts[col] = Number(result[0].values[0][i]);
    });
    for (const l of this._meta.multiValueColumns) {
      const r = this.exec(`SELECT COUNT(DISTINCT v) FROM ${listTable(l)}`);
      if (r.length) counts[l] = Number(r[0].values[0][0]);
    }
    return counts;
  }

  getSampleValues(colName: string, limit: number = 5): string[] {
    if (!this.db) return [];
    const sql = this.isList(colName)
      ? `SELECT v FROM ${listTable(baseOf(colName))} GROUP BY v ORDER BY COUNT(*) DESC LIMIT ${limit}`
      : `SELECT DISTINCT ${q(colName)} FROM data WHERE ${q(colName)} != '' AND ${q(colName)} IS NOT NULL LIMIT ${limit}`;
    try {
      const result = this.exec(sql);
      if (!result.length) return [];
      return result[0].values.map((row) => String(row[0] ?? ""));
    } catch {
      return [];
    }
  }

  convertToMeasure(colName: string): boolean {
    if (!this.db) return false;
    try {
      this.db.run(
        `UPDATE data SET ${q(colName)} = CASE
          WHEN ${q(colName)} IS NULL OR TRIM(${q(colName)}) = '' OR ${q(colName)} = 'N/A' THEN NULL
          ELSE CAST(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(${q(colName)}), '$', ''), ',', ''), ' ', ''), '%', '') AS REAL)
        END`
      );
      return true;
    } catch {
      return false;
    }
  }

  updateMeta(meta: DatasetMeta) {
    this._meta = meta;
  }

  rawQuery(sql: string): Record<string, string | number>[] {
    if (!this.db) return [];
    const result = this.exec(sql);
    if (!result.length) return [];
    return result[0].values.map((row) => {
      const obj: Record<string, string | number> = {};
      result[0].columns.forEach((col, i) => {
        obj[col] = (row[i] ?? "") as string | number;
      });
      return obj;
    });
  }

  exportViewCsv(): string {
    if (!this.db) return "";
    const header = this.detailColumns();
    const result = this.exec(`SELECT ${header.map(q).join(", ")} FROM data`);
    if (!result.length) return "";
    const lines: string[] = [header.map((c) => `"${c.replace(/"/g, '""')}"`).join(",")];
    for (const row of result[0].values) {
      lines.push(
        row.map((v) => {
          if (v == null) return "";
          if (typeof v === "number") return String(v);
          return `"${String(v).replace(/"/g, '""')}"`;
        }).join(",")
      );
    }
    return lines.join("\n");
  }

  saveSettings(settings: { name: string; role: string; agg: string }[], barMeasure: string = "count") {
    if (!this.db) return;
    this.db.run("DROP TABLE IF EXISTS _settings");
    this.db.run("CREATE TABLE _settings (name TEXT PRIMARY KEY, role TEXT, agg TEXT)");
    const stmt = this.db.prepare("INSERT INTO _settings VALUES (?, ?, ?)");
    for (const s of settings) {
      stmt.run([s.name, s.role, s.agg]);
    }
    stmt.run(["_bar_measure", barMeasure, ""]);
    stmt.free();
  }

  loadSettings(): { name: string; role: string; agg: string }[] | null {
    if (!this.db) return null;
    try {
      const result = this.exec("SELECT * FROM _settings");
      if (!result.length) return null;
      return result[0].values.map((row) => ({
        name: String(row[0] ?? ""),
        role: String(row[1] ?? ""),
        agg: String(row[2] ?? ""),
      }));
    } catch {
      return null;
    }
  }
}
