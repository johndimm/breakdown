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

let wasmBasePath = "";

export function setWasmBasePath(path: string) {
  wasmBasePath = path.endsWith("/") ? path : path + "/";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sqlPromise: Promise<any> | null = null;

async function getSqlJs() {
  if (!sqlPromise) {
    sqlPromise = import("sql.js").then((mod) => {
      const initSqlJs = mod.default;
      return initSqlJs({
        locateFile: () => `${wasmBasePath}sql-wasm.wasm`,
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
  private _viewSql: string | null = null;

  get meta(): DatasetMeta | null {
    return this._meta;
  }

  get viewSql(): string | null {
    return this._viewSql;
  }

  set viewSql(sql: string | null) {
    this._viewSql = sql;
  }

  private static readonly NUMERIC_TYPES = ["INTEGER", "REAL", "NUMERIC", "FLOAT", "DOUBLE", "INT", "BIGINT", "SMALLINT", "TINYINT", "DECIMAL"];
  private static readonly ID_PATTERNS = ["id", "year", "decade", "version", "code"];

  private _classifyColumn(name: string, sqlType: string): ColumnInfo {
    const isNumeric = BreakdownDatabase.NUMERIC_TYPES.some((t) => sqlType.includes(t));
    const lowerName = name.toLowerCase();
    const isIdLike = BreakdownDatabase.ID_PATTERNS.some((p) => lowerName.includes(p));
    return { name, type: isNumeric && !isIdLike ? "REAL" : "TEXT" };
  }

  private _buildAutoJoin(tableNames: string[]): { sql: string; columns: ColumnInfo[] } {
    interface FKRelation {
      fromTable: string;
      toTable: string;
      pairs: { from: string; to: string }[];
    }

    const relations: FKRelation[] = [];
    for (const table of tableNames) {
      const fkResult: ExecResult[] = this.db.exec(`PRAGMA foreign_key_list("${table}")`);
      if (fkResult.length === 0) continue;

      const byId = new Map<number, FKRelation>();
      for (const row of fkResult[0].values) {
        const id = row[0] as number;
        const toTable = String(row[2]);
        const fromCol = String(row[3]);
        let toCol = String(row[4] ?? "");

        if (!toCol) {
          const pkResult: ExecResult[] = this.db.exec(`PRAGMA table_info("${toTable}")`);
          if (pkResult.length > 0) {
            const pkRow = pkResult[0].values.find((r) => (r[5] as number) > 0);
            if (pkRow) toCol = String(pkRow[1]);
          }
        }

        if (!byId.has(id)) {
          byId.set(id, { fromTable: table, toTable, pairs: [] });
        }
        byId.get(id)!.pairs.push({ from: fromCol, to: toCol });
      }

      for (const rel of byId.values()) {
        if (rel.fromTable === rel.toTable) continue;
        relations.push(rel);
      }
    }

    // No FKs — fall back to the largest table
    if (relations.length === 0) {
      let largest = tableNames[0];
      let maxRows = 0;
      for (const t of tableNames) {
        const count = (this.db.exec(`SELECT COUNT(*) FROM "${t}"`)[0]?.values[0][0] as number) || 0;
        if (count > maxRows) { maxRows = count; largest = t; }
      }
      const pragma: ExecResult[] = this.db.exec(`PRAGMA table_info("${largest}")`);
      const cols = pragma.length > 0
        ? pragma[0].values.map((r: (string | number | null)[]) =>
            this._classifyColumn(String(r[1]), String(r[2]).toUpperCase()))
        : [];
      return { sql: `SELECT * FROM "${largest}"`, columns: cols };
    }

    // Find fact table: most tables reachable via outgoing FKs
    let factTable = tableNames[0];
    let maxReach = 0;
    for (const table of tableNames) {
      const visited = new Set<string>();
      const queue = [table];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const rel of relations) {
          if (rel.fromTable === current && !visited.has(rel.toTable)) {
            visited.add(rel.toTable);
            queue.push(rel.toTable);
          }
        }
      }
      if (visited.size > maxReach) {
        maxReach = visited.size;
        factTable = table;
      } else if (visited.size === maxReach && visited.size > 0) {
        const countA = (this.db.exec(`SELECT COUNT(*) FROM "${table}"`)[0]?.values[0][0] as number) || 0;
        const countB = (this.db.exec(`SELECT COUNT(*) FROM "${factTable}"`)[0]?.values[0][0] as number) || 0;
        if (countA > countB) factTable = table;
      }
    }

    // BFS from fact table to build JOINs
    const joined = new Set([factTable]);
    const joinClauses: string[] = [];
    const fkCols = new Set<string>();
    const bfsQueue = [factTable];

    while (bfsQueue.length > 0) {
      const current = bfsQueue.shift()!;
      for (const rel of relations) {
        if (rel.fromTable === current && !joined.has(rel.toTable)) {
          joined.add(rel.toTable);
          const cond = rel.pairs
            .map((p) => `"${rel.fromTable}"."${p.from}" = "${rel.toTable}"."${p.to}"`)
            .join(" AND ");
          joinClauses.push(`LEFT JOIN "${rel.toTable}" ON ${cond}`);
          for (const p of rel.pairs) {
            fkCols.add(`${rel.fromTable}.${p.from}`);
            fkCols.add(`${rel.toTable}.${p.to}`);
          }
          bfsQueue.push(rel.toTable);
        }
      }
    }

    // Collect non-PK, non-FK columns from each joined table
    interface ColEntry { table: string; name: string; sqlType: string }
    const tableColMap = new Map<string, ColEntry[]>();
    const nameCount = new Map<string, number>();

    for (const table of joined) {
      const pragma: ExecResult[] = this.db.exec(`PRAGMA table_info("${table}")`);
      if (pragma.length === 0) continue;
      const entries: ColEntry[] = [];
      for (const row of pragma[0].values) {
        const colName = String(row[1]);
        const sqlType = String(row[2]).toUpperCase();
        const isPK = (row[5] as number) > 0;
        const isFK = fkCols.has(`${table}.${colName}`);
        if (isPK || isFK) continue;
        entries.push({ table, name: colName, sqlType });
        nameCount.set(colName, (nameCount.get(colName) || 0) + 1);
      }
      tableColMap.set(table, entries);
    }

    // Build SELECT with aliases for duplicate column names
    const selectParts: string[] = [];
    const resultColumns: ColumnInfo[] = [];

    for (const table of joined) {
      const entries = tableColMap.get(table) || [];
      const singleCol = entries.length === 1;
      for (const entry of entries) {
        let alias: string;
        if ((nameCount.get(entry.name) || 0) > 1) {
          alias = singleCol ? table : `${table}_${entry.name}`;
        } else {
          alias = entry.name;
        }
        selectParts.push(`"${table}"."${entry.name}" AS "${alias}"`);
        resultColumns.push(this._classifyColumn(alias, entry.sqlType));
      }
    }

    if (selectParts.length === 0) {
      const cols = tableNames.map(() => "*").join(", ");
      return { sql: `SELECT ${cols} FROM "${factTable}" ${joinClauses.join(" ")}`, columns: [] };
    }

    return {
      sql: `SELECT ${selectParts.join(", ")} FROM "${factTable}" ${joinClauses.join(" ")}`,
      columns: resultColumns,
    };
  }

  async loadSqliteFile(buffer: ArrayBuffer, tableName?: string) {
    const SQL = await getSqlJs();
    this.db = new SQL.Database(new Uint8Array(buffer));

    const tableNames = this.getTableNames();
    if (tableNames.length === 0) throw new Error("No tables found in database");

    this.db.run("DROP VIEW IF EXISTS data");
    this.db.run("DROP TABLE IF EXISTS data");

    let columns: ColumnInfo[];

    if (tableName) {
      const viewSql = `SELECT * FROM "${tableName}"`;
      this.db.run(`CREATE VIEW data AS ${viewSql}`);
      this._viewSql = viewSql;
      const pragma: ExecResult[] = this.db.exec(`PRAGMA table_info("${tableName}")`);
      columns = pragma.length > 0
        ? pragma[0].values.map((r: (string | number | null)[]) =>
            this._classifyColumn(String(r[1]), String(r[2]).toUpperCase()))
        : [];
    } else if (tableNames.length === 1) {
      const viewSql = `SELECT * FROM "${tableNames[0]}"`;
      this.db.run(`CREATE VIEW data AS ${viewSql}`);
      this._viewSql = viewSql;
      const pragma: ExecResult[] = this.db.exec(`PRAGMA table_info("${tableNames[0]}")`);
      columns = pragma.length > 0
        ? pragma[0].values.map((r: (string | number | null)[]) =>
            this._classifyColumn(String(r[1]), String(r[2]).toUpperCase()))
        : [];
    } else {
      const result = this._buildAutoJoin(tableNames);
      this.db.run(`CREATE VIEW data AS ${result.sql}`);
      this._viewSql = result.sql;
      columns = result.columns;
    }

    const dimensions = columns.filter((c) => c.type === "TEXT").map((c) => c.name);
    const measures = columns.filter((c) => c.type === "REAL").map((c) => c.name);
    measures.push("count");

    const AVG_PATTERNS = ["rating", "score", "rate", "avg", "average", "percent", "pct"];
    const measureAgg: Record<string, "SUM" | "AVG"> = {};
    for (const m of measures) {
      const lower = m.toLowerCase();
      measureAgg[m] = AVG_PATTERNS.some((p) => lower.includes(p)) ? "AVG" : "SUM";
    }
    measureAgg["count"] = "SUM";

    const SAMPLE_SIZE = 200;
    const IMAGE_PATTERNS = ["poster", "image", "img", "photo", "thumbnail", "thumb", "avatar", "logo", "icon"];
    const urlColumns: Record<string, "image" | "link"> = {};
    for (const col of columns) {
      if (col.type !== "TEXT") continue;
      const sampleResult: ExecResult[] = this.db.exec(
        `SELECT "${col.name}" FROM data WHERE "${col.name}" IS NOT NULL AND "${col.name}" != '' LIMIT ${SAMPLE_SIZE}`
      );
      if (sampleResult.length > 0) {
        const hasUrl = sampleResult[0].values.some(
          (r: (string | number | null)[]) => {
            const v = String(r[0] || "");
            return v.startsWith("http://") || v.startsWith("https://");
          }
        );
        if (hasUrl) {
          const lower = col.name.toLowerCase();
          urlColumns[col.name] = IMAGE_PATTERNS.some((p) => lower.includes(p)) ? "image" : "link";
        }
      }
    }

    const transforms: Transform[] = [];
    const urlColSet = new Set(Object.keys(urlColumns));
    if (urlColSet.size > 0) {
      transforms.push({
        type: "detect",
        description: `URL columns detected: ${[...urlColSet].map((c) => `${c} (${urlColumns[c]})`).join(", ")}`,
        columns: [...urlColSet],
      });
    }

    const excludedDims = new Set(urlColSet);
    const totalRows = (this.db.exec("SELECT COUNT(*) FROM data")[0]?.values[0][0] as number) || 0;
    if (totalRows > 0 && dimensions.length > 0) {
      const countSql = dimensions.map((d) => `COUNT(DISTINCT "${d}") as "${d}"`).join(", ");
      const countResult: ExecResult[] = this.db.exec(`SELECT ${countSql} FROM data`);
      if (countResult.length > 0) {
        const row = countResult[0];
        const rowLevelExcluded: string[] = [];
        row.columns.forEach((col: string, i: number) => {
          const distinct = row.values[0][i] as number;
          if (distinct > totalRows * 0.8) {
            excludedDims.add(col);
            rowLevelExcluded.push(col);
          }
        });
        if (rowLevelExcluded.length > 0) {
          transforms.push({
            type: "exclude",
            description: `Excluded as row-level data (>80% unique): ${rowLevelExcluded.join(", ")}`,
            columns: rowLevelExcluded,
          });
        }
      }
    }

    const finalDimensions = dimensions.filter((d) => !excludedDims.has(d));

    // Detect multi-value dimension columns from sampled data (check all TEXT columns, not just non-excluded)
    const MULTI_SAMPLE = 200;
    const multiValueColumns = new Set<string>();
    for (const dim of dimensions) {
      const sampleResult: ExecResult[] = this.db.exec(
        `SELECT "${dim}" FROM data WHERE "${dim}" IS NOT NULL AND "${dim}" != '' LIMIT ${MULTI_SAMPLE}`
      );
      if (sampleResult.length === 0) continue;
      let hitCount = 0;
      const vals = sampleResult[0].values;
      for (const r of vals) {
        if (String(r[0] || "").includes(", ")) hitCount++;
      }
      const hitRatio = hitCount / vals.length;
      if (hitRatio <= 0.1) continue;

      // Skip free-text columns: if average part length is long, it's prose, not a list
      let totalPartLen = 0;
      let partCount = 0;
      for (const r of vals) {
        const val = String(r[0] || "");
        if (val.includes(", ")) {
          const parts = val.split(", ");
          for (const p of parts) { totalPartLen += p.trim().length; partCount++; }
        }
      }
      const avgPartLen = partCount > 0 ? totalPartLen / partCount : 0;
      if (avgPartLen > 50) continue;

      if (hitRatio <= 0.5) {
        const checkResult: ExecResult[] = this.db.exec(
          `SELECT "${dim}" FROM data WHERE "${dim}" IS NOT NULL AND "${dim}" != '' LIMIT 1000`
        );
        if (checkResult.length > 0) {
          const standalone = new Set<string>();
          const afterParts = new Set<string>();
          for (const r of checkResult[0].values) {
            const val = String(r[0] || "");
            if (!val.includes(", ")) {
              standalone.add(val);
            } else {
              const parts = val.split(", ");
              for (let p = 1; p < parts.length; p++) afterParts.add(parts[p].trim());
            }
          }
          let matchCount = 0;
          for (const part of afterParts) {
            if (standalone.has(part)) matchCount++;
          }
          const forwardRatio = afterParts.size > 0 ? matchCount / afterParts.size : 0;
          const reverseRatio = standalone.size > 0 ? matchCount / standalone.size : 0;
          if (forwardRatio < 0.2 && reverseRatio < 0.4) continue;
        }
      }

      multiValueColumns.add(dim);
    }

    // If multi-value columns were found, rebuild the view to split them
    if (multiValueColumns.size > 0 && this._viewSql) {
      const origViewSql = this._viewSql;
      this.db.run("DROP VIEW IF EXISTS data");

      const selectParts: string[] = [];
      const newColumns: ColumnInfo[] = [];
      const newDimensions: string[] = [];

      const newExcludedDims = new Set(excludedDims);
      for (const col of columns) {
        if (multiValueColumns.has(col.name)) {
          const wasExcluded = excludedDims.has(col.name);
          selectParts.push(
            `CASE WHEN INSTR("${col.name}", ', ') > 0 THEN SUBSTR("${col.name}", 1, INSTR("${col.name}", ', ') - 1) ELSE "${col.name}" END AS "${col.name}"`
          );
          const etcName = `${col.name}_etc`;
          selectParts.push(
            `CASE WHEN INSTR("${col.name}", ', ') > 0 THEN SUBSTR("${col.name}", INSTR("${col.name}", ', ') + 2) ELSE '' END AS "${etcName}"`
          );
          newColumns.push({ name: col.name, type: "TEXT" });
          newColumns.push({ name: etcName, type: "TEXT" });
          if (!wasExcluded) {
            newDimensions.push(col.name);
            newDimensions.push(etcName);
          } else {
            newExcludedDims.add(col.name);
            newExcludedDims.add(etcName);
          }
          transforms.push({
            type: "split",
            description: `Split "${col.name}" into first value and "${etcName}" (remaining values)`,
            columns: [col.name, etcName],
          });
        } else {
          selectParts.push(`"${col.name}"`);
          newColumns.push(col);
          if (col.type === "TEXT" && !excludedDims.has(col.name) && finalDimensions.includes(col.name)) {
            newDimensions.push(col.name);
          }
        }
      }

      const newViewSql = `SELECT ${selectParts.join(", ")} FROM (${origViewSql})`;
      this.db.run(`CREATE VIEW data AS ${newViewSql}`);
      this._viewSql = newViewSql;

      this._meta = {
        dimensions: newDimensions,
        measures,
        measureAgg,
        columns: newColumns,
        multiValueColumns,
        urlColumns,
        transforms,
      };
    } else {
      this._meta = {
        dimensions: finalDimensions,
        measures,
        measureAgg,
        columns,
        multiValueColumns: new Set(),
        urlColumns,
        transforms,
      };
    }
  }

  getTableNames(): string[] {
    if (!this.db) return [];
    const result: ExecResult[] = this.db.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '_settings' ORDER BY name"
    );
    if (result.length === 0) return [];
    return result[0].values.map((r: (string | number | null)[]) => String(r[0]));
  }

  async loadCSV(rows: Record<string, string>[]) {
    if (rows.length === 0) return;
    this._viewSql = null;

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
        !lowerName.includes("version") &&
        !lowerName.includes("code")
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
      const hitRatio = hitCount / SAMPLE_SIZE;
      if (hitRatio > 0.1) {
        // Skip free-text columns: if average part length is long, it's prose, not a list
        let csvTotalPartLen = 0;
        let csvPartCount = 0;
        for (let i = 0; i < SAMPLE_SIZE; i++) {
          const val = rows[i][rawName] || "";
          if (val.includes(", ")) {
            const parts = val.split(", ");
            for (const p of parts) { csvTotalPartLen += p.trim().length; csvPartCount++; }
          }
        }
        const csvAvgPartLen = csvPartCount > 0 ? csvTotalPartLen / csvPartCount : 0;
        if (csvAvgPartLen > 50) continue;

        // Only run the standalone validation for borderline cases.
        if (hitRatio <= 0.5) {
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
          const forwardRatio = afterParts.size > 0 ? matchCount / afterParts.size : 0;
          const reverseRatio = standalone.size > 0 ? matchCount / standalone.size : 0;
          if (forwardRatio < 0.2 && reverseRatio < 0.4) continue;
        }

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
    if (!this.db || dimensions.length === 0) return {};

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

  exportViewCsv(): string {
    if (!this.db) return "";
    const result: ExecResult[] = this.db.exec("SELECT * FROM data");
    if (result.length === 0) return "";
    const cols = result[0].columns;
    const lines: string[] = [cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(",")];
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
