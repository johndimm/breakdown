"use client";

import React, { useState, useMemo } from "react";
import { BreakdownDatabase, DatasetMeta, ColumnInfo, Transform } from "@/lib/database";

function formatSql(sql: string): string {
  return sql
    .replace(/\bSELECT\b/gi, "SELECT\n  ")
    .replace(/,\s*"/g, ',\n  "')
    .replace(/\bFROM\b/gi, "\nFROM")
    .replace(/\bLEFT JOIN\b/gi, "\nLEFT JOIN")
    .replace(/\bON\b/gi, "\n  ON");
}

interface ColumnSetting {
  name: string;
  originalType: "TEXT" | "REAL";
  role: "dimension" | "measure" | "excluded";
  agg: "SUM" | "AVG";
  cardinality: number;
  samples: string[];
}

interface SchemaReviewProps {
  db: BreakdownDatabase;
  meta: DatasetMeta;
  barMeasure: string;
  onConfirm: (meta: DatasetMeta, barMeasure: string) => void;
}

export default function SchemaReview({ db, meta, barMeasure: initialBarMeasure, onConfirm }: SchemaReviewProps) {
  const totalRows = db.getTotalRows();
  const allCardinalities = useMemo(() => db.getAllCardinalities(), [db]);

  const initialSettings = useMemo(() => {
    const dimSet = new Set(meta.dimensions);
    const measureSet = new Set(meta.measures.filter((m) => m !== "count"));
    const colMap = new Map(meta.columns.map((c) => [c.name, c]));

    function makeSetting(name: string, role: "dimension" | "measure" | "excluded"): ColumnSetting {
      const col = colMap.get(name);
      const card = allCardinalities[name] || 0;
      const samples = db.getSampleValues(name, 4);
      return {
        name,
        originalType: col?.type || "TEXT",
        role,
        agg: role === "measure" ? (meta.measureAgg[name] || "SUM") : "SUM",
        cardinality: card,
        samples,
      };
    }

    // Build in order: dimensions (sorted), measures, excluded
    const result: ColumnSetting[] = [];
    for (const d of meta.dimensions) {
      if (d.endsWith("_etc") && meta.multiValueColumns.has(d.slice(0, -4))) continue;
      result.push(makeSetting(d, "dimension"));
    }
    for (const m of meta.measures) {
      if (m === "count") continue;
      result.push(makeSetting(m, "measure"));
    }
    for (const col of meta.columns) {
      if (col.name.endsWith("__sort")) continue;
      if (!dimSet.has(col.name) && !measureSet.has(col.name)) {
        result.push(makeSetting(col.name, "excluded"));
      }
    }
    return result;
  }, [meta, allCardinalities, db]);

  const [settings, setSettings] = useState<ColumnSetting[]>(initialSettings);
  const [barMeasure, setBarMeasure] = useState(initialBarMeasure);

  function setRole(index: number, role: "dimension" | "measure" | "excluded") {
    setSettings((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], role };
      return next;
    });
  }

  function setAgg(index: number, agg: "SUM" | "AVG") {
    setSettings((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], agg };
      return next;
    });
  }

  function moveWithinRole(index: number, direction: -1 | 1) {
    setSettings((prev) => {
      const item = prev[index];
      const sameRole = prev
        .map((s, i) => ({ s, i }))
        .filter((x) => x.s.role === item.role);
      const posInRole = sameRole.findIndex((x) => x.i === index);
      const targetPos = posInRole + direction;
      if (targetPos < 0 || targetPos >= sameRole.length) return prev;
      const targetIndex = sameRole[targetPos].i;
      const next = [...prev];
      next[index] = prev[targetIndex];
      next[targetIndex] = prev[index];
      return next;
    });
  }

  function handleConfirm() {
    const newDimensions: string[] = [];
    const newMeasures: string[] = [];
    const newMeasureAgg: Record<string, "SUM" | "AVG"> = {};
    const newColumns: ColumnInfo[] = [];

    for (const s of settings) {
      const colType = s.role === "measure" ? "REAL" : s.originalType;
      newColumns.push({ name: s.name, type: colType as "TEXT" | "REAL" });

      if (s.role === "dimension") {
        newDimensions.push(s.name);
        if (meta.multiValueColumns.has(s.name)) newDimensions.push(s.name + "_etc");
      } else if (s.role === "measure") {
        if (s.originalType === "TEXT") {
          db.convertToMeasure(s.name);
        }
        newMeasures.push(s.name);
        newMeasureAgg[s.name] = s.agg;
      }
    }

    newMeasures.push("count");
    newMeasureAgg["count"] = "SUM";

    const newMeta: DatasetMeta = {
      ...meta,
      dimensions: newDimensions,
      measures: newMeasures,
      measureAgg: newMeasureAgg,
      columns: newColumns,
    };

    db.updateMeta(newMeta);
    db.saveSettings(settings.map((s) => ({ name: s.name, role: s.role, agg: s.agg })), barMeasure);
    onConfirm(newMeta, barMeasure);
  }

  const dims = settings.filter((s) => s.role === "dimension");
  const measures = settings.filter((s) => s.role === "measure");
  const excluded = settings.filter((s) => s.role === "excluded");

  // Live preview: use first dimension as groupBy, show first few rows
  const previewDim = dims[0]?.name || "";
  const previewMeasures = measures.map((m) => m.name);
  const previewAgg = Object.fromEntries(measures.map((m) => [m.name, m.agg]));

  const previewRows = useMemo(() => {
    if (!previewDim || previewMeasures.length === 0) return [];
    const aggParts = previewMeasures.map(
      (m) => `${previewAgg[m] || "SUM"}("${m}") as "${m}"`
    );
    const sql = `SELECT "${previewDim}", ${aggParts.join(", ")}, COUNT(*) as "count" FROM data GROUP BY "${previewDim}" ORDER BY "count" DESC LIMIT 5`;
    try {
      return db.rawQuery(sql);
    } catch {
      return [];
    }
  }, [db, previewDim, previewMeasures, previewAgg]);

  function renderSection(
    title: string,
    description: string,
    items: ColumnSetting[],
    showAgg: boolean
  ) {
    return (
      <>
        <tr className="schema-section-row">
          <td colSpan={6}>
            <span className="schema-section-title">{title}</span>
            <span className="schema-section-desc"> &mdash; {description}</span>
          </td>
        </tr>
        {items.length === 0 && (
          <tr className="schema-row">
            <td colSpan={6} className="schema-empty">None</td>
          </tr>
        )}
        {items.map((s, posInSection) => {
          const idx = settings.indexOf(s);
          const pct = totalRows > 0 ? Math.round((s.cardinality / totalRows) * 100) : 0;
          return (
            <tr key={s.name} className="schema-row">
              <td className="schema-col-order">
                <button
                  className="schema-arrow"
                  disabled={posInSection === 0}
                  onClick={() => moveWithinRole(idx, -1)}
                >&#x25B2;</button>
                <button
                  className="schema-arrow"
                  disabled={posInSection === items.length - 1}
                  onClick={() => moveWithinRole(idx, 1)}
                >&#x25BC;</button>
              </td>
              <td className="schema-col-name">{s.name.replace(/_/g, " ")}</td>
              <td className="schema-col-card">
                {s.cardinality.toLocaleString()}
                <span className="schema-pct"> ({pct}%)</span>
              </td>
              <td className="schema-col-samples">{s.samples.join(", ")}</td>
              <td className="schema-col-role">
                <select
                  value={s.role}
                  onChange={(e) =>
                    setRole(idx, e.target.value as "dimension" | "measure" | "excluded")
                  }
                >
                  <option value="dimension">Dimension</option>
                  <option value="measure">Measure</option>
                  <option value="excluded">Excluded</option>
                </select>
              </td>
              <td className="schema-col-agg">
                {showAgg && s.role === "measure" && (
                  <select
                    value={s.agg}
                    onChange={(e) => setAgg(idx, e.target.value as "SUM" | "AVG")}
                  >
                    <option value="SUM">Total (SUM)</option>
                    <option value="AVG">Average (AVG)</option>
                  </select>
                )}
              </td>
            </tr>
          );
        })}
      </>
    );
  }

  function formatPreviewNum(val: number, agg: string): string {
    if (agg === "AVG") {
      return val.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    }
    return val % 1 === 0
      ? val.toLocaleString()
      : val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  return (
    <div className="schema-review">
      <p className="schema-subtitle">
        {totalRows.toLocaleString()} rows, {settings.length} columns
      </p>

      {db.viewSql && (
        <div className="schema-transforms">
          <h3>View</h3>
          <p className="schema-transforms-desc">
            How the data was assembled from the database:
          </p>
          <pre className="schema-sql">{formatSql(db.viewSql)}</pre>
          <button
            className="download-csv-btn"
            onClick={() => {
              const csv = db.exportViewCsv();
              if (!csv) return;
              const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = "view.csv";
              a.click();
              URL.revokeObjectURL(url);
            }}
          >
            Download CSV
          </button>
        </div>
      )}

      {meta.transforms.length > 0 && (
        <div className="schema-transforms">
          <h3>Data Transformations</h3>
          <p className="schema-transforms-desc">
            Changes applied while loading the data:
          </p>
          <ul>
            {meta.transforms.map((t: Transform, i: number) => (
              <li key={i} className={`transform-${t.type}`}>{t.description}</li>
            ))}
          </ul>
        </div>
      )}

      <table className="schema-table">
        <thead>
          <tr>
            <th></th>
            <th>Column</th>
            <th>Distinct Values</th>
            <th>Samples</th>
            <th>Role</th>
            <th>Aggregation</th>
          </tr>
        </thead>
        <tbody>
          {renderSection(
            "Dimensions",
            "Categories to group by and filter on. Appear as row labels and in the sidebar.",
            dims,
            false
          )}
          {renderSection(
            "Measures",
            "Numbers that get totaled or averaged for each group.",
            measures,
            true
          )}
          {renderSection(
            "Excluded",
            "Columns hidden from the analysis. Too many unique values, or not useful.",
            excluded,
            false
          )}
        </tbody>
      </table>

      <div className="schema-bar-setting">
        <label>
          Bar chart based on:{" "}
          <select value={barMeasure} onChange={(e) => setBarMeasure(e.target.value)}>
            {measures.map((m) => (
              <option key={m.name} value={m.name}>{m.name.replace(/_/g, " ")}</option>
            ))}
            <option value="count">count</option>
          </select>
        </label>
      </div>

      {previewRows.length > 0 && (
        <div className="schema-preview">
          <h3>Preview</h3>
          <p className="schema-preview-desc">
            Grouped by <strong>{previewDim.replace(/_/g, " ")}</strong>, top 5 by count:
          </p>
          <table className="schema-preview-table">
            <thead>
              <tr>
                <th>{previewDim.replace(/_/g, " ")}</th>
                {previewMeasures.map((m) => (
                  <th key={m}>{m.replace(/_/g, " ")}</th>
                ))}
                <th>count</th>
              </tr>
            </thead>
            <tbody>
              {previewRows.map((row, i) => (
                <tr key={i}>
                  <td>{String(row[previewDim] ?? "")}</td>
                  {previewMeasures.map((m) => (
                    <td key={m} className="measure-cell">
                      {formatPreviewNum(Number(row[m]) || 0, previewAgg[m] || "SUM")}
                    </td>
                  ))}
                  <td className="measure-cell">{Number(row["count"] || 0).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <button className="explore-btn" onClick={handleConfirm}>
        Start Exploring
      </button>
    </div>
  );
}
