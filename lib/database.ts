import { analyzeDataset, binIndex } from "dataset-reader";
import type { Analysis, AnalyzedColumn, Overrides, Repeated } from "dataset-reader";
import type { BreakdownSource } from "./source";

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
  /** Where the relative paths in an image column start. */
  imageBases: Record<string, string>;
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
  /** Set when a summary table drives the display (large fact tables). */
  summary: SummaryInfo | null;
}

export interface SummaryInfo {
  rows: number;
  /** Dimensions left out to keep the summary small. */
  removed: string[];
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

/** A table the display queries can run on: the fact table or a summary of it. */
interface Source {
  table: string;
  listTable: (dim: string) => string;
  /** Summary rows stand for many fact rows, so they are aggregated differently. */
  isSummary: boolean;
}

const source = (table: string, listPrefix: string, isSummary: boolean): Source => ({
  table,
  listTable: (dim) => q(`${listPrefix}${dim}`),
  isSummary,
});

const FACT = source("data", "list__", false);
const SUMMARY = source("summary", "summary_list__", true);
// The summary of the rows that match the current search.
const SEARCHED = source("searched", "searched_list__", true);

export const ETC = "_etc";

// Dimensions with more distinct values than this are hidden until the
// selection narrows them down.
export const MAX_DIMENSION_CARDINALITY = 500;

// Fact tables with more rows than this get a summary table.
const LARGE_FACT_ROWS = 100_000;
// Dimensions are left out of the summary as needed to stay within this size.
const MAX_SUMMARY_ROWS = 50_000;
// The first dimensions in display order get the first claim on that space.
const PRIORITY_DIMS = 3;

// Range dimensions are made for at most this many measures (the first ones).
const MAX_RANGE_DIMS = 6;

export function baseOf(dim: string): string {
  return dim.endsWith(ETC) ? dim.slice(0, -ETC.length) : dim;
}

export class BreakdownDatabase implements BreakdownSource {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private db: any = null;
  private _meta: DatasetMeta | null = null;
  private _viewSql: string | null = null;
  private _analysis: Analysis | null = null;
  private summarized = false;
  private searchedFor: string | null = null;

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
  async loadRows(
    rows: Record<string, string>[],
    options: { imageBaseUrl?: string; viewSql?: string; overrides?: Overrides; repeated?: Repeated[] } = {}
  ) {
    if (rows.length === 0) throw new Error("No rows found");
    const analysis = analyzeDataset(rows, { imageBaseUrl: options.imageBaseUrl, overrides: options.overrides, repeated: options.repeated });
    this._analysis = analysis;
    this._viewSql = options.viewSql || null;

    const SQL = await getSqlJs();
    this.db = new SQL.Database();
    this.summarized = false;
    this.searchedFor = null;

    const cols = analysis.columns.filter((c) => c.role !== "hidden");
    const columns: ColumnInfo[] = [];
    const labels: Record<string, string> = {};
    const measureAgg: Record<string, "SUM" | "AVG"> = {};
    const urlColumns: Record<string, "image" | "link"> = {};
    const imageBases: Record<string, string> = {};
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
      // A number that repeats in the view (the grain rule) groups by its ranges only.
      const isRanged = c.role === "dimension" && c.kind === "number";
      const isNumber = isMeasure || isRanged;
      stored.push({
        name: c.name,
        type: isNumber ? "REAL" : "TEXT",
        get: (i) => {
          const v = analysis.rows[i][c.name];
          if (isNumber) return v == null || v === "" ? null : Number(v);
          return v == null ? "" : String(v);
        },
      });
      columns.push({ name: c.name, type: isNumber ? "REAL" : "TEXT" });

      if (c.kind === "image" || c.kind === "link") urlColumns[c.name] = c.kind;
      if (c.kind === "image" && c.imageBaseUrl) imageBases[c.name] = c.imageBaseUrl;
      if (c.role === "dimension" && !isRanged) {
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
      // Numbers also get a range dimension for grouping.
      if (isNumber && c.bins && (c.cardinality ?? 0) >= 15 && rangeCount++ < MAX_RANGE_DIMS) {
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
      this.db.run(`CREATE TABLE ${FACT.listTable(dim)} (rid INTEGER, v TEXT)`);
      const ls = this.db.prepare(`INSERT INTO ${FACT.listTable(dim)} VALUES (?, ?)`);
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
      this.indexList(FACT, dim);
    }

    // Dimension order: best first, or the order chosen on the Open page (range
    // dimensions then go last); each list is followed by its _etc companion.
    if (options.overrides?.order?.length) {
      const pos = new Map(analysis.dimensions.map((d, i) => [d, i]));
      const rank = (s: { name: string; score: number }) => pos.get(s.name) ?? 1e6 - s.score;
      scored.sort((a, b) => rank(a) - rank(b));
    } else {
      scored.sort((a, b) => b.score - a.score);
    }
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
      imageBases,
      transforms,
      ordinal,
      numericDims,
      sortKeys,
      rollups,
      labels,
      summary: null,
    };
    if (N > LARGE_FACT_ROWS) this.summarize(!!options.overrides?.order?.length);
  }

  private indexList(src: Source, dim: string) {
    const name = `${src.table}.${dim}`;
    this.db.run(`CREATE INDEX ${q(name + ".v")} ON ${src.listTable(dim)} (v, rid)`);
    this.db.run(`CREATE INDEX ${q(name + ".rid")} ON ${src.listTable(dim)} (rid)`);
  }

  // ---------- summary table ----------

  private scalar(sql: string): number {
    return Number(this.exec(sql)[0].values[0][0]);
  }

  /**
   * Choose the dimensions to summarize by. The top few dimensions are tried
   * first, then the others from fewest to most values (ranges and very large
   * dimensions last), so that as many as possible fit.
   */
  private chooseDimensions(userOrdered: boolean): string[] {
    const meta = this._meta!;
    const dims = meta.dimensions.filter((d) => !this.isEtc(d));
    const size: Record<string, number> = {};
    const hiddenAtStart = new Set<string>();
    for (const d of dims) {
      size[d] = this.scalar(`SELECT COUNT(DISTINCT ${q(d)}) FROM data`);
      // A list is grouped by whole cells but displayed by item.
      const shown = this.isList(d) ? this.scalar(`SELECT COUNT(DISTINCT v) FROM ${FACT.listTable(d)}`) : size[d];
      if (shown > MAX_DIMENSION_CARDINALITY) hiddenAtStart.add(d);
    }
    const first = (userOrdered ? dims : dims.filter((d) => !hiddenAtStart.has(d))).slice(0, PRIORITY_DIMS);
    const tier = (d: string) => (hiddenAtStart.has(d) ? 2 : meta.sortKeys[d] ? 1 : 0);
    const others = dims.filter((d) => !first.includes(d)).sort((a, b) => tier(a) - tier(b) || size[a] - size[b]);

    // DISTINCT with LIMIT stops at the first combination over the limit.
    const fits = (group: string[]) =>
      this.scalar(
        `SELECT COUNT(*) FROM (SELECT DISTINCT ${group.map(q).join(", ")} FROM data LIMIT ${MAX_SUMMARY_ROWS + 1})`
      ) <= MAX_SUMMARY_ROWS;

    // Adding a dimension never reduces the group count, so a batch that fits can
    // be taken whole; one that doesn't is halved. The result is the same as
    // trying one dimension at a time, with fewer scans of the fact table.
    const kept: string[] = [];
    const take = (batch: string[]) => {
      if (!batch.length) return;
      if (fits([...kept, ...batch])) {
        kept.push(...batch);
      } else if (batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        take(batch.slice(0, mid));
        take(batch.slice(mid));
      }
    };
    take([...first, ...others]);
    return kept.some((d) => size[d] > 1) ? kept : [];
  }

  private summarize(userOrdered: boolean) {
    const meta = this._meta!;
    const kept = new Set(this.chooseDimensions(userOrdered));
    if (!kept.size) return; // nothing fits, so keep using the fact table
    const isKept = (d: string) => kept.has(this.isEtc(d) ? baseOf(d) : d);

    const removed = meta.dimensions.filter((d) => !this.isEtc(d) && !isKept(d));
    meta.dimensions = meta.dimensions.filter(isKept);
    this.createSummary(SUMMARY);
    meta.summary = { rows: this.scalar(`SELECT COUNT(*) FROM ${SUMMARY.table}`), removed };
    this.summarized = true;
  }

  /** GROUP BY all the summary's dimensions, with every measure. */
  private createSummary(dest: Source, search = "") {
    const meta = this._meta!;
    const dims = meta.dimensions.filter((d) => !this.isEtc(d));
    const select = dims.map(q);
    for (const d of dims) {
      const key = meta.sortKeys[d];
      if (key) select.push(`MIN(${q(key)}) AS ${q(key)}`);
    }
    // An average can't be re-aggregated, but its sum and count can.
    meta.measures.forEach((m, i) => {
      if (m === "count") return;
      select.push(`SUM(${this.measureExpr(m)}) AS __s${i}`);
      if (meta.measureAgg[m] === "AVG") select.push(`COUNT(${this.measureExpr(m)}) AS __n${i}`);
    });
    select.push(`COUNT(*) AS __count`);

    // A rollup dimension that was left out can only ever show its "All" rows.
    const where = Object.entries(meta.rollups)
      .filter(([d]) => !dims.includes(d))
      .map(([d, all]) => `${q(d)} = ${lit(all)}`);
    const sp = this.searchPredicate(search);
    if (sp) where.push(sp);

    this.db.run(`DROP TABLE IF EXISTS ${dest.table}`);
    this.db.run(
      `CREATE TABLE ${dest.table} AS SELECT ${select.join(", ")} FROM data
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""} GROUP BY ${dims.map(q).join(", ")}`
    );

    for (const d of dims) {
      if (!this.isList(d)) {
        this.db.run(`CREATE INDEX ${q(`${dest.table}.${d}`)} ON ${dest.table} (${q(d)})`);
        continue;
      }
      // Equal cells have equal items, so one fact row per cell supplies them.
      this.db.run(`DROP TABLE IF EXISTS ${dest.listTable(d)}`);
      this.db.run(`CREATE TABLE ${dest.listTable(d)} (rid INTEGER, v TEXT)`);
      this.db.run(
        `INSERT INTO ${dest.listTable(d)}
         SELECT s.rowid, l.v FROM ${dest.table} s
         JOIN (SELECT ${q(d)} AS cell, MIN(rowid) AS fact_rid FROM data GROUP BY ${q(d)}) c ON c.cell = s.${q(d)}
         JOIN ${FACT.listTable(d)} l ON l.rid = c.fact_rid`
      );
      this.indexList(dest, d);
    }
  }

  /**
   * The table behind the display. Search looks at every text column, including
   * those not in the summary, so each new search summarizes its matching rows.
   */
  private displaySource(search: string): Source {
    if (!this.summarized) return FACT;
    if (!search) return SUMMARY;
    if (search !== this.searchedFor) {
      this.searchedFor = null;
      this.createSummary(SEARCHED, search);
      this.searchedFor = search;
    }
    return SEARCHED;
  }

  // ---------- WHERE clauses ----------

  private filterPredicate(src: Source, dim: string, value: string): string {
    if (this.isList(dim)) {
      return `${src.table}.rowid IN (SELECT rid FROM ${src.listTable(baseOf(dim))} WHERE v = ${lit(value)})`;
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
  private where(src: Source, filters: Filters, search = "", groupBy: string | null = null): string {
    const parts: string[] = [];
    for (const [dim, val] of Object.entries(filters)) {
      parts.push(this.filterPredicate(src, dim, val));
    }
    const rollups = this._meta?.rollups || {};
    for (const [dim, val] of Object.entries(rollups)) {
      if (filters[dim] != null) continue;
      if (src.isSummary && !this._meta!.dimensions.includes(dim)) continue; // applied when it was built
      if (dim === groupBy) parts.push(`${q(dim)} <> ${lit(val)}`);
      else parts.push(`${q(dim)} = ${lit(val)}`);
    }
    // A summary is already limited to the rows matching the search.
    const sp = src.isSummary ? "" : this.searchPredicate(search);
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
    const src = this.displaySource(search);
    const parts = dimensions.map((d, i) => {
      const w = this.where(src, filters, search, d);
      const W = w ? ` WHERE ${w}` : "";
      if (this.isList(d)) {
        const exclude = this.isEtc(d) ? this.selectedListValues(d, filters) : [];
        const ex = exclude.length ? ` AND l.v NOT IN (${exclude.map(lit).join(", ")})` : "";
        return `(SELECT COUNT(DISTINCT l.v) FROM ${src.listTable(baseOf(d))} l WHERE l.rid IN (SELECT ${src.table}.rowid FROM ${src.table}${W})${ex}) AS c${i}`;
      }
      return `(SELECT COUNT(DISTINCT ${q(d)}) FROM ${src.table}${W}) AS c${i}`;
    });
    const result = this.exec(`SELECT ${parts.join(", ")}`);
    const counts: Record<string, number> = {};
    if (!result.length) return counts;
    dimensions.forEach((d, i) => {
      counts[d] = Number(result[0].values[0][i]) || 0;
    });
    return counts;
  }

  private measureExpr(m: string): string {
    // Ordinal dimensions that double as measures are stored as text.
    const col = this._meta?.numericDims.has(m) ? `CAST(NULLIF(${q(m)}, '') AS REAL)` : q(m);
    return col;
  }

  private aggExpr(src: Source, m: string): string {
    const agg = this._meta?.measureAgg[m] || "SUM";
    if (!src.isSummary) return `${agg}(${this.measureExpr(m)})`;
    const i = this._meta!.measures.indexOf(m);
    // Adding up partial sums leaves noise in the last digit (0.73749999999999993
    // for 0.7375), which changes rounding and breaks ties when sorting. Keep 15
    // significant digits; for sums, also drop what is left of a cancelled zero.
    // (CAST because sums of integers would otherwise use integer division.)
    const x = agg === "AVG" ? `CAST(SUM(__s${i}) AS REAL) / SUM(__n${i})` : `ROUND(SUM(__s${i}), 10)`;
    return `CASE WHEN SUM(__s${i}) IS NULL THEN NULL ELSE CAST(printf('%.15g', ${x}) AS REAL) END`;
  }

  private countExpr(src: Source): string {
    return src.isSummary ? "COALESCE(SUM(__count), 0)" : "COUNT(*)";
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
    const src = this.displaySource(search);
    const w = this.where(src, filters, search, groupBy);
    const aggParts = aggregates.map((a) => `${this.aggExpr(src, a)} AS ${q(a)}`);
    aggParts.push(`${this.countExpr(src)} AS "count"`);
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
      sql = `SELECT l.v AS g, ${aggParts.join(", ")}
             FROM ${src.table} JOIN ${src.listTable(baseOf(groupBy))} l ON l.rid = ${src.table}.rowid
             ${where ? `WHERE ${where}` : ""} GROUP BY l.v ORDER BY ${order}, "count" DESC`;
    } else {
      sql = `SELECT ${q(groupBy)} AS g, ${aggParts.join(", ")}
             FROM ${src.table} ${w ? `WHERE ${w}` : ""} GROUP BY ${q(groupBy)}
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
    const src = this.displaySource(search);
    const w = this.where(src, filters, search, groupBy);
    const parts = [...aggregates.map((a) => `${this.aggExpr(src, a)} AS ${q(a)}`), `${this.countExpr(src)} AS "count"`];
    const result = this.exec(`SELECT ${parts.join(", ")} FROM ${src.table} ${w ? `WHERE ${w}` : ""}`);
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
    const w = this.where(FACT, filters, search, null);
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
    const src = this.displaySource(search);
    const w = this.where(src, filters, search, null);
    const result = this.exec(`SELECT ${this.countExpr(src)} FROM ${src.table}${w ? ` WHERE ${w}` : ""}`);
    if (!result.length) return 0;
    return Number(result[0].values[0][0]);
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
}
