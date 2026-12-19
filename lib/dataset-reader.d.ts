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
    overridden?: boolean;
    auto?: { role: string; agg?: "SUM" | "AVG" };
  }

  /** A table whose rows repeat in the fact view: its numbers are not measures. */
  export interface Repeated {
    table: string;
    uses: number;
    rows: number;
    columns: string[];
  }

  /** Schema edits from the Open page. */
  export interface Overrides {
    columns?: Record<string, { role?: "dimension" | "measure" | "both" | "detail" | "hidden"; agg?: "SUM" | "AVG" }>;
    order?: string[];
    card?: { image?: string; title?: string; description?: string };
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

  export function analyzeDataset(
    rows: Record<string, string>[],
    options?: { imageBaseUrl?: string; overrides?: Overrides; repeated?: Repeated[] }
  ): Analysis;
  export function readFile(
    file: File,
    options?: { table?: string }
  ): Promise<{ columns: string[]; rows: Record<string, string>[]; tables?: string[]; source?: string; sql?: string; repeated?: Repeated[] }>;
  export function loadOverrides(key: string): Overrides;
  export function saveOverrides(key: string, overrides: Overrides): void;
  export function binIndex(bins: Bins, v: number | null): number;
  export function formatNum(n: number): string;
  export function setWasmUrl(url: string): void;
  export function detectFormat(url: string): "csv" | "tsv" | "sqlite";
  export function parseCSV(text: string): { columns: string[]; rows: Record<string, string>[] };
  export function parseSQLite(
    buffer: ArrayBuffer,
    options?: { table?: string }
  ): Promise<{ columns: string[]; rows: Record<string, string>[]; tables: string[]; source: string; sql?: string; repeated?: Repeated[] }>;
}

declare module "dataset-reader/reader/open-page.js" {
  import type { ReactNode, ReactElement } from "react";
  import type { Analysis, Overrides } from "dataset-reader";

  export interface OpenSource {
    name?: string;
    url?: string;
    sql?: string;
    table?: string;
  }

  export function OpenPage(props: {
    app: "filterpanel" | "breakdown";
    analysis: Analysis | null;
    source: OpenSource | null;
    overrides?: Overrides;
    loading?: boolean;
    error?: string | null;
    onOpenUrl: (url: string, name?: string, imageBaseUrl?: string) => void;
    onOpenFile: (file: File) => void;
    onApply: (overrides: Overrides) => void;
    onExplore: () => void;
    extraSources?: ReactNode;
    appSettings?: ReactNode;
    links?: { label: string; href: string }[];
    hideSources?: boolean;
  }): ReactElement;
  export default OpenPage;
}
