import type { DatasetMeta, Filters } from "./database";
import type { BreakdownSource } from "./source";
import type { Dataset } from "./sql";
import type { Connection, SqlRequest } from "./sql-server";

export async function requestSql<T>(connection: Connection, request: SqlRequest): Promise<T> {
  const res = await fetch("/api/sql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ connection, request }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body as T;
}

type Cell = string | number | null;

/** A MySQL or Postgres dataset, queried in place. Nothing is copied to SQLite. */
export class ServerDatabase implements BreakdownSource {
  readonly meta: DatasetMeta;

  constructor(
    private connection: Connection,
    private dataset: Dataset
  ) {
    const { dimensions, measures } = dataset;
    const measureAgg: DatasetMeta["measureAgg"] = { count: "SUM" };
    for (const m of measures) measureAgg[m.name] = m.agg;
    const ordered = dimensions.filter((d) => ["number", "integer", "inexact", "date"].includes(d.kind));
    this.meta = {
      dimensions: dimensions.map((d) => d.name),
      measures: [...measures.map((m) => m.name), "count"],
      measureAgg,
      columns: [],
      multiValueColumns: new Set(),
      urlColumns: {},
      imageBases: {},
      transforms: [],
      ordinal: new Set(ordered.map((d) => d.name)),
      numericDims: new Set(),
      sortKeys: {},
      rollups: {},
      labels: {},
      summary: null,
    };
  }

  get summaryTable() {
    return this.dataset.summary;
  }

  private run<T>(request: SqlRequest) {
    return requestSql<T>(this.connection, request);
  }

  async queryCounts(_dimensions: string[], filters: Filters, search = "") {
    const r = await this.run<{ counts: Record<string, number> }>({
      op: "counts",
      dataset: this.dataset,
      selection: { filters, search },
    });
    return r.counts;
  }

  async breakdown(groupBy: string, _aggregates: string[], filters: Filters, search: string, orderBy: string, sortDir: string) {
    const { values } = await this.run<{ values: Cell[][] }>({
      op: "breakdown",
      dataset: this.dataset,
      selection: { filters, search },
      groupBy,
      orderBy,
      sortDir,
    });
    return values.map(([g, ...rest]) => {
      const row: Record<string, string | number> = { [groupBy]: g ?? "" };
      this.meta.measures.forEach((m, i) => (row[m] = rest[i] ?? ""));
      return row;
    });
  }

  async totals(_aggregates: string[], filters: Filters, search: string) {
    const { values } = await this.run<{ values: (number | null)[] }>({
      op: "totals",
      dataset: this.dataset,
      selection: { filters, search },
    });
    return Object.fromEntries(this.meta.measures.map((m, i) => [m, values[i]]));
  }

  async getDetail(filters: Filters, search: string, orderBy: string, sortDir: string, limit: number) {
    const { header, values } = await this.run<{ header: string[]; values: Cell[][] }>({
      op: "detail",
      dataset: this.dataset,
      selection: { filters, search },
      orderBy,
      sortDir,
      limit,
    });
    return { header, rows: values.map((v) => Object.fromEntries(header.map((h, i) => [h, v[i] ?? ""]))) };
  }

  async getDistinctValues(dim: string, filters: Filters, search = "") {
    return (await this.breakdown(dim, [], filters, search, "1", "ASC")).map((r) => String(r[dim]));
  }

  async getTotalRows(filters: Filters = {}, search = "") {
    return Number((await this.totals([], filters, search)).count) || 0;
  }
}
