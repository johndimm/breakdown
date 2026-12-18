import type { DatasetMeta, Filters } from "./database";

type Result<T> = T | Promise<T>;

/** What the display needs: browser SQLite, or SQL on a server database. */
export interface BreakdownSource {
  readonly meta: DatasetMeta | null;
  queryCounts(dimensions: string[], filters: Filters, search?: string): Result<Record<string, number>>;
  breakdown(
    groupBy: string,
    aggregates: string[],
    filters: Filters,
    search: string,
    orderBy: string,
    sortDir: string
  ): Result<Record<string, string | number>[]>;
  totals(
    aggregates: string[],
    filters: Filters,
    search: string,
    groupBy: string | null
  ): Result<Record<string, number | null>>;
  getDetail(
    filters: Filters,
    search: string,
    orderBy: string,
    sortDir: string,
    limit: number
  ): Result<{ header: string[]; rows: Record<string, string | number>[] }>;
  getDistinctValues(dim: string, filters: Filters, search?: string): Result<string[]>;
  getTotalRows(filters?: Filters, search?: string): Result<number>;
}
