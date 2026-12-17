declare module "dataset-reader" {
  export interface Bins {
    edges: number[];
    labels: string[];
  }

  export interface AnalyzedColumn {
    name: string;
    label: string;
    source: string;
    role: "dimension" | "measure" | "detail" | "hidden";
    kind: string;
    fill: number;
    position: number;
    cardinality?: number;
    score?: number;
    agg?: "SUM" | "AVG";
    unit?: string;
    ordinal?: boolean;
    alsoMeasure?: boolean;
    derived?: string;
    rollup?: string;
    bins?: Bins | null;
    reason?: string;
    imageBaseUrl?: string;
  }

  export interface Analysis {
    rows: Record<string, string | number | null>[];
    columns: AnalyzedColumn[];
    columnMap: Record<string, AnalyzedColumn>;
    dimensions: string[];
    measures: string[];
    card: { image: string; imageBaseUrl: string; title: string; description: string };
    transforms: { type: string; description: string; columns: string[] }[];
    rowCount: number;
  }

  export function analyzeDataset(rows: Record<string, string>[], options?: { imageBaseUrl?: string }): Analysis;
  export function binIndex(bins: Bins, v: number | null): number;
  export function formatNum(n: number): string;
  export function setWasmUrl(url: string): void;
  export function detectFormat(url: string): "csv" | "tsv" | "sqlite";
  export function parseCSV(text: string): { columns: string[]; rows: Record<string, string>[] };
  export function parseSQLite(
    buffer: ArrayBuffer,
    options?: { table?: string }
  ): Promise<{ columns: string[]; rows: Record<string, string>[]; tables: string[]; source: string; sql?: string }>;
}
