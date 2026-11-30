export interface ColumnInfo {
  name: string;
  type: "TEXT" | "REAL";
}

export interface Transform {
  type: "split" | "parse" | "detect" | "exclude";
  description: string;
  columns: string[];
}

export interface DatasetMeta {
  dimensions: string[];
  measures: string[];
  measureAgg: Record<string, "SUM" | "AVG">;
  columns: ColumnInfo[];
  multiValueColumns: Set<string>;
  urlColumns: Record<string, "image" | "link">;
  transforms: Transform[];
}

interface ExecResult {
  columns: string[];
  values: (string | number | null)[][];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sqlPromise: Promise<any> | null = null;

async function getSqlJs() {
  if (!sqlPromise) {
    sqlPromise = import("sql.js").then((mod) => {
      const initSqlJs = mod.default;
      return initSqlJs({
        locateFile: () => "/sql-wasm.wasm",
      });
    });
  }
  return sqlPromise;
}

function isNumeric(value: string): boolean {
  if (value === "" || value == null) return false;
  return !isNaN(parseFloat(value)) && isFinite(Number(value));
}

function clean(s: string): string {
  return s.replace(/[^_a-zA-Z0-9]/g, "");
}

function parseAwards(text: string): Record<string, number> {
  const result = { Oscar_wins: 0, Oscar_noms: 0, Other_wins: 0, Other_noms: 0 };
  if (!text || text === "N/A") return result;
  const wonOscar = text.match(/[Ww]on (\d+) Oscar/);
  if (wonOscar) result.Oscar_wins = parseInt(wonOscar[1]);
  const nomOscar = text.match(/[Nn]ominated for (\d+) Oscar/);
  if (nomOscar) result.Oscar_noms = parseInt(nomOscar[1]);
  const otherWins = text.match(/(?:Another |^)(\d+) win/);
  if (otherWins) result.Other_wins = parseInt(otherWins[1]);
  const otherNoms = text.match(/(\d+) nomination/);
  if (otherNoms) result.Other_noms = parseInt(otherNoms[1]);
  return result;
}

export class BreakdownDatabase {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private db: any = null;
  private _meta: DatasetMeta | null = null;

  get meta(): DatasetMeta | null {
    return this._meta;
  }

  async loadCSV(rows: Record<string, string>[]) {
    if (rows.length === 0) return;

    const SQL = await getSqlJs();
    this.db = new SQL.Database();

    const rawHeaders = Object.keys(rows[0]);
    const headers = rawHeaders.map((h) => clean(h));
    const displayNames: Record<string, string> = {};
    rawHeaders.forEach((h, i) => {
      displayNames[headers[i]] = h;
    });

    // Guess types from first non-empty row
    const sampleRow = rows.find((r) =>
      rawHeaders.some((h) => r[h] !== "" && r[h] != null)
    ) || rows[0];

    const columns: ColumnInfo[] = headers.map((h, i) => {
      const raw = rawHeaders[i];
      const val = sampleRow[raw] || "";
      const lowerName = h.toLowerCase();
      if (
        isNumeric(val) &&
        !lowerName.includes("id") &&
        !lowerName.includes("year") &&
        !lowerName.includes("decade") &&
        !lowerName.includes("version")
      ) {
        return { name: h, type: "REAL" as const };
      }
      return { name: h, type: "TEXT" as const };
    });

    const dimensions = columns.filter((c) => c.type === "TEXT").map((c) => c.name);
    const measures = columns.filter((c) => c.type === "REAL").map((c) => c.name);
    measures.push("count");

    const transforms: Transform[] = [];

    // Detect multi-value dimension columns (values containing ", ")
    // and split them into numbered columns (e.g. Country -> Country1, Country2)
    const multiValueRaw = new Set<string>();
    const multiValueClean = new Set<string>();
    const SAMPLE_SIZE = Math.min(rows.length, 200);
    const maxParts: Record<string, number> = {};
    for (const dim of dimensions) {
      const rawIdx = headers.indexOf(dim);
      const rawName = rawHeaders[rawIdx];
      let hitCount = 0;
      for (let i = 0; i < SAMPLE_SIZE; i++) {
        const val = rows[i][rawName] || "";
        if (val.includes(", ")) hitCount++;
      }
      if (hitCount / SAMPLE_SIZE > 0.1) {
        // Verify it's truly multi-value: parts after the comma should also appear
        // as standalone values elsewhere. If "Action, Comedy" is multi-value,
        // "Comedy" should appear on its own in other rows.
        const standalone = new Set<string>();
        const afterParts = new Set<string>();
        const checkSize = Math.min(rows.length, 1000);
        for (let i = 0; i < checkSize; i++) {
          const val = rows[i][rawName] || "";
          if (!val.includes(", ")) {
            standalone.add(val);
          } else {
            const parts = val.split(", ");
            for (let p = 1; p < parts.length; p++) {
              afterParts.add(parts[p].trim());
            }
          }
        }
        let matchCount = 0;
        for (const part of afterParts) {
          if (standalone.has(part)) matchCount++;
        }
        const overlapRatio = afterParts.size > 0 ? matchCount / afterParts.size : 0;
        // If fewer than 40% of after-comma parts appear standalone, it's not a list
        if (overlapRatio < 0.4) continue;

        multiValueRaw.add(rawName);
        multiValueClean.add(dim);
        let maxP = 1;
        for (const row of rows) {
          const val = row[rawName] || "";
          const parts = val.split(", ").length;
          if (parts > maxP) maxP = parts;
        }
        maxParts[rawName] = maxP;
      }
    }

    if (multiValueClean.size > 0) {
      for (const dim of multiValueClean) {
        transforms.push({
          type: "split",
          description: `Split "${dim}" into first value and "${dim}_etc" (remaining values)`,
          columns: [dim, `${dim}_etc`],
        });
      }
    }

    // Parse structured text fields like Awards into numeric columns
    const AWARDS_COLS = ["awards"];
    const awardsParseCols = new Set<string>();
    for (let i = 0; i < columns.length; i++) {
      if (AWARDS_COLS.includes(columns[i].name.toLowerCase())) {
        awardsParseCols.add(rawHeaders[i]);
      }
    }

    if (awardsParseCols.size > 0) {
      transforms.push({
        type: "parse",
        description: `Parsed "Awards" text into Oscar_wins, Oscar_noms, Other_wins, Other_noms`,
        columns: ["Oscar_wins", "Oscar_noms", "Other_wins", "Other_noms"],
      });
    }

    // Build expanded column list, replacing multi-value columns with numbered ones
    const finalColumns: ColumnInfo[] = [];
    const finalDimensions: string[] = [];
    const insertMap: { rawName: string; colType: "TEXT" | "REAL"; splitIndex?: number; awardsField?: string }[] = [];

    for (let i = 0; i < columns.length; i++) {
      const col = columns[i];
      const rawName = rawHeaders[i];
      if (awardsParseCols.has(rawName)) {
        const fields = ["Oscar_wins", "Oscar_noms", "Other_wins", "Other_noms"];
        for (const f of fields) {
          finalColumns.push({ name: f, type: "REAL" });
          insertMap.push({ rawName, colType: "REAL", awardsField: f });
        }
      } else if (multiValueRaw.has(rawName)) {
        finalColumns.push({ name: col.name, type: "TEXT" });
        finalDimensions.push(col.name);
        insertMap.push({ rawName, colType: "TEXT", splitIndex: 0 });

        const restName = `${col.name}_etc`;
        finalColumns.push({ name: restName, type: "TEXT" });
        finalDimensions.push(restName);
        insertMap.push({ rawName, colType: "TEXT", splitIndex: -1 });
      } else {
        finalColumns.push(col);
        if (col.type === "TEXT") finalDimensions.push(col.name);
        insertMap.push({ rawName, colType: col.type });
      }
    }

    const finalMeasures = finalColumns.filter((c) => c.type === "REAL").map((c) => c.name);
    finalMeasures.push("count");

    const AVG_PATTERNS = ["rating", "score", "rate", "avg", "average", "percent", "pct"];
    const measureAgg: Record<string, "SUM" | "AVG"> = {};
    for (const m of finalMeasures) {
      const lower = m.toLowerCase();
      measureAgg[m] = AVG_PATTERNS.some((p) => lower.includes(p)) ? "AVG" : "SUM";
    }
    measureAgg["count"] = "SUM";

    const avgMeasures = finalMeasures.filter((m) => measureAgg[m] === "AVG");
    if (avgMeasures.length > 0) {
      transforms.push({
        type: "detect",
        description: `Detected as averages (not totals): ${avgMeasures.join(", ")}`,
        columns: avgMeasures,
      });
    }

    // Detect URL columns and classify as image or link
    const IMAGE_PATTERNS = ["poster", "image", "img", "photo", "thumbnail", "thumb", "avatar", "logo", "icon"];
    const urlColumns: Record<string, "image" | "link"> = {};
    const urlColSet = new Set<string>();
    for (let ci = 0; ci < finalColumns.length; ci++) {
      const col = finalColumns[ci];
      if (col.type !== "TEXT") continue;
      const rawName = insertMap[ci].rawName;
      let isUrl = false;
      for (let i = 0; i < SAMPLE_SIZE; i++) {
        const val = rows[i]?.[rawName] || "";
        if (val.startsWith("http://") || val.startsWith("https://")) {
          isUrl = true;
          break;
        }
      }
      if (isUrl) {
        const lower = col.name.toLowerCase();
        const isImage = IMAGE_PATTERNS.some((p) => lower.includes(p));
        urlColumns[col.name] = isImage ? "image" : "link";
        urlColSet.add(col.name);
      }
    }

    if (urlColSet.size > 0) {
      transforms.push({
        type: "detect",
        description: `URL columns detected: ${[...urlColSet].map((c) => `${c} (${urlColumns[c]})`).join(", ")}`,
        columns: [...urlColSet],
      });
    }

    const excludedDims = new Set(urlColSet);

    this._meta = { dimensions: finalDimensions, measures: finalMeasures, measureAgg, columns: finalColumns, multiValueColumns: multiValueClean, urlColumns, transforms };

    const colDefs = finalColumns
      .map((c) => `"${c.name}" ${c.type}`)
      .join(", ");
    this.db.run(`CREATE TABLE data (${colDefs})`);

    const placeholders = finalColumns.map(() => "?").join(", ");
    const stmt = this.db.prepare(
      `INSERT INTO data VALUES (${placeholders})`
    );

    this.db.run("BEGIN TRANSACTION");
    for (const row of rows) {
      const values = insertMap.map((m) => {
        const val = row[m.rawName];
        if (m.awardsField) {
          const parsed = parseAwards(val || "");
          return parsed[m.awardsField as keyof typeof parsed];
        }
        if (m.splitIndex != null) {
          const parts = (val || "").split(", ").map((s) => s.trim());
          if (m.splitIndex === -1) {
            return parts.slice(1).join(", ");
          }
          return parts[m.splitIndex] || "";
        }
        if (m.colType === "REAL") {
          const n = parseFloat(val);
          return isNaN(n) ? 0 : n;
        }
        return val || "";
      });
      stmt.run(values);
    }
    stmt.free();
    this.db.run("COMMIT");

    // Create indexes on dimension columns for faster filtering
    for (const dim of dimensions) {
      this.db.run(`CREATE INDEX IF NOT EXISTS "idx_${dim}" ON data ("${dim}")`);
    }

    // Exclude columns whose cardinality is close to total rows (row-level data)
    const totalRows = rows.length;
    const rowLevelExcluded: string[] = [];
    if (totalRows > 0 && finalDimensions.length > 0) {
      const countSql = finalDimensions
        .map((d) => `COUNT(DISTINCT "${d}") as "${d}"`)
        .join(", ");
      const countResult: ExecResult[] = this.db.exec(`SELECT ${countSql} FROM data`);
      if (countResult.length > 0) {
        const row = countResult[0];
        row.columns.forEach((col: string, i: number) => {
          const distinct = row.values[0][i] as number;
          if (distinct > totalRows * 0.8) {
            excludedDims.add(col);
            rowLevelExcluded.push(col);
          }
        });
      }
    }
    if (rowLevelExcluded.length > 0) {
      transforms.push({
        type: "exclude",
        description: `Excluded as row-level data (>80% unique): ${rowLevelExcluded.join(", ")}`,
        columns: rowLevelExcluded,
      });
    }
    if (excludedDims.size > 0) {
      this._meta!.dimensions = finalDimensions.filter((d) => !excludedDims.has(d));
    }
    this._meta!.transforms = transforms;
  }

  queryCounts(
    dimensions: string[],
    whereClause: string
  ): Record<string, number> {
    if (!this.db) return {};

    const selects = dimensions
      .map((d) => `COUNT(DISTINCT "${d}") as "${d}"`)
      .join(", ");
    const where = whereClause ? ` WHERE ${whereClause}` : "";
    const sql = `SELECT ${selects} FROM data${where}`;
    const result: ExecResult[] = this.db.exec(sql);

    if (result.length === 0) return {};
    const row = result[0];
    const counts: Record<string, number> = {};
    row.columns.forEach((col: string, i: number) => {
      counts[col] = row.values[0][i] as number;
    });
    return counts;
  }

  breakdown(
    groupBy: string,
    aggregates: string[],
    whereClause: string,
    orderBy: string,
    sortDir: string
  ): Record<string, string | number>[] {
    if (!this.db) return [];

    const agg = this._meta?.measureAgg || {};
    const aggParts = aggregates.map((a) => `${agg[a] || "SUM"}("${a}") as "${a}"`);
    const selectParts = [`"${groupBy}"`, ...aggParts, `COUNT(*) as "count"`];
    const selects = selectParts.join(", ");
    const where = whereClause ? ` WHERE ${whereClause}` : "";

    let orderClause: string;
    if (orderBy === "1" || orderBy === groupBy) {
      orderClause = `"${groupBy}" ${sortDir}`;
    } else if (orderBy === "count" || !aggregates.includes(orderBy)) {
      orderClause = `"count" ${sortDir}`;
    } else {
      orderClause = `"${orderBy}" ${sortDir}`;
    }

    const sql = `SELECT ${selects} FROM data${where} GROUP BY "${groupBy}" ORDER BY ${orderClause}`;
    const result: ExecResult[] = this.db.exec(sql);

    if (result.length === 0) return [];
    return result[0].values.map((row: (string | number | null)[]) => {
      const obj: Record<string, string | number> = {};
      result[0].columns.forEach((col: string, i: number) => {
        obj[col] = (row[i] ?? "") as string | number;
      });
      return obj;
    });
  }

  getDetail(
    whereClause: string,
    orderBy: string,
    sortDir: string,
    limit: number
  ): { header: string[]; rows: Record<string, string | number>[] } {
    if (!this.db || !this._meta)
      return { header: [], rows: [] };

    const where = whereClause ? ` WHERE ${whereClause}` : "";
    let orderClause = "";
    if (orderBy) {
      orderClause = ` ORDER BY "${orderBy}" ${sortDir}`;
    }

    const sql = `SELECT * FROM data${where}${orderClause} LIMIT ${limit}`;
    const result: ExecResult[] = this.db.exec(sql);

    if (result.length === 0) {
      return {
        header: this._meta.columns.map((c) => c.name),
        rows: [],
      };
    }

    return {
      header: result[0].columns,
      rows: result[0].values.map((row: (string | number | null)[]) => {
        const obj: Record<string, string | number> = {};
        result[0].columns.forEach((col: string, i: number) => {
          obj[col] = (row[i] ?? "") as string | number;
        });
        return obj;
      }),
    };
  }

  getDistinctValues(dim: string, whereClause: string): string[] {
    if (!this.db) return [];
    const where = whereClause ? ` WHERE ${whereClause}` : "";
    const sql = `SELECT DISTINCT "${dim}" FROM data${where} ORDER BY "${dim}"`;
    const result: ExecResult[] = this.db.exec(sql);
    if (result.length === 0) return [];
    return result[0].values.map((row: (string | number | null)[]) => String(row[0] ?? ""));
  }

  getTotalRows(whereClause: string): number {
    if (!this.db) return 0;
    const where = whereClause ? ` WHERE ${whereClause}` : "";
    const result: ExecResult[] = this.db.exec(`SELECT COUNT(*) FROM data${where}`);
    if (result.length === 0) return 0;
    return result[0].values[0][0] as number;
  }

  getAllCardinalities(): Record<string, number> {
    if (!this.db || !this._meta) return {};
    const cols = this._meta.columns.map((c) => c.name);
    const selects = cols.map((c) => `COUNT(DISTINCT "${c}") as "${c}"`).join(", ");
    const result: ExecResult[] = this.db.exec(`SELECT ${selects} FROM data`);
    if (result.length === 0) return {};
    const counts: Record<string, number> = {};
    result[0].columns.forEach((col: string, i: number) => {
      counts[col] = result[0].values[0][i] as number;
    });
    return counts;
  }

  getSampleValues(colName: string, limit: number = 5): string[] {
    if (!this.db) return [];
    const result: ExecResult[] = this.db.exec(
      `SELECT DISTINCT "${colName}" FROM data WHERE "${colName}" != '' AND "${colName}" IS NOT NULL LIMIT ${limit}`
    );
    if (result.length === 0) return [];
    return result[0].values.map((row: (string | number | null)[]) => String(row[0] ?? ""));
  }

  convertToMeasure(colName: string): boolean {
    if (!this.db) return false;
    try {
      this.db.run(
        `UPDATE data SET "${colName}" = CASE
          WHEN "${colName}" IS NULL OR TRIM("${colName}") = '' OR "${colName}" = 'N/A' THEN 0
          ELSE CAST(REPLACE(REPLACE(REPLACE(REPLACE(TRIM("${colName}"), '$', ''), ',', ''), ' ', ''), '%', '') AS REAL)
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
    const result: ExecResult[] = this.db.exec(sql);
    if (result.length === 0) return [];
    return result[0].values.map((row: (string | number | null)[]) => {
      const obj: Record<string, string | number> = {};
      result[0].columns.forEach((col: string, i: number) => {
        obj[col] = (row[i] ?? "") as string | number;
      });
      return obj;
    });
  }

  saveSettings(settings: { name: string; role: string; agg: string }[], barMeasure: string = "count") {
    if (!this.db) return;
    this.db.run("DROP TABLE IF EXISTS _settings");
    this.db.run(
      "CREATE TABLE _settings (name TEXT PRIMARY KEY, role TEXT, agg TEXT)"
    );
    const stmt = this.db.prepare(
      "INSERT INTO _settings VALUES (?, ?, ?)"
    );
    for (const s of settings) {
      stmt.run([s.name, s.role, s.agg]);
    }
    stmt.run(["_bar_measure", barMeasure, ""]);
    stmt.free();
  }

  loadSettings(): { name: string; role: string; agg: string }[] | null {
    if (!this.db) return null;
    try {
      const result: ExecResult[] = this.db.exec("SELECT * FROM _settings");
      if (result.length === 0) return null;
      return result[0].values.map((row: (string | number | null)[]) => ({
        name: String(row[0] ?? ""),
        role: String(row[1] ?? ""),
        agg: String(row[2] ?? ""),
      }));
    } catch {
      return null;
    }
  }
}
