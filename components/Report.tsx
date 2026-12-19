"use client";

import React, { useEffect, useLayoutEffect, useState, useRef } from "react";
import type { Filters } from "@/lib/database";
import type { BreakdownSource } from "@/lib/source";
import { resolveImage } from "@/lib/resolve-image";

function formatNumber(num: number | null, isAvg?: boolean): string {
  if (num == null || !isFinite(num)) return "";
  const a = Math.abs(num);
  if (isAvg) {
    const digits = a === 0 ? 1 : a < 1 ? 3 : a < 10 ? 2 : a < 1000 ? 1 : 0;
    return num.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }
  return num % 1 === 0
    ? num.toLocaleString()
    : num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

interface ReportProps {
  db: BreakdownSource;
  groupBy: string;
  measures: string[];
  aggregates: string[];
  measureAgg: Record<string, "SUM" | "AVG">;
  filters: Filters;
  search: string;
  ordinal: boolean;
  labels: Record<string, string>;
  urlColumns: Record<string, "image" | "link">;
  imageBases: Record<string, string>;
  barMeasure: string;
  onAddFilter: (dim: string, value: string) => void;
  onDimValuesUpdated: (dim: string, values: string[]) => void;
}

function renderCell(value: string, colType?: "image" | "link", imageBase?: string) {
  if (!colType || !value) return value;
  if (colType === "image") {
    return <img src={resolveImage(value, imageBase)} alt="" style={{ maxHeight: 60 }} />;
  }
  return <a href={value} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>link</a>;
}

export default function Report({
  db,
  groupBy,
  measures,
  aggregates,
  measureAgg,
  filters,
  search,
  ordinal,
  labels,
  urlColumns,
  imageBases,
  barMeasure,
  onAddFilter,
  onDimValuesUpdated,
}: ReportProps) {
  // Ordered dimensions (years, ranges) read best in their natural order, so
  // a sort the user chose lasts only as long as the dimension it was chosen for.
  const defaultSort = { orderBy: ordinal ? "1" : "count", sortDir: ordinal ? ("ASC" as const) : ("DESC" as const) };
  const [sort, setSort] = useState<{ groupBy: string; orderBy: string; sortDir: "ASC" | "DESC" } | null>(null);
  if (sort && sort.groupBy !== groupBy) setSort(null);
  const { orderBy, sortDir } = sort?.groupBy === groupBy ? sort : defaultSort;
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const [detailRows, setDetailRows] = useState<Record<string, string | number>[]>([]);
  const [detailHeader, setDetailHeader] = useState<string[]>([]);

  // groupBy is kept with the rows: it changes before the new rows arrive.
  const [result, setResult] = useState<{
    groupBy: string;
    lines: Record<string, string | number>[];
    totals: Record<string, number | null>;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [queryError, setQueryError] = useState("");
  const detailRequest = useRef(0);

  useLayoutEffect(() => {
    let current = true;
    // Only dim the report if the query is slow enough to notice.
    const timer = setTimeout(() => setBusy(true), 200);
    detailRequest.current++;
    setExpandedRow(null);
    (async () => {
      try {
        const [lines, totals] = await Promise.all([
          db.breakdown(groupBy, aggregates, filters, search, orderBy, sortDir),
          db.totals(aggregates, filters, search, groupBy),
        ]);
        if (!current) return;
        setResult({ groupBy, lines, totals });
        setQueryError("");
      } catch (err: unknown) {
        if (current) setQueryError(err instanceof Error ? err.message : String(err));
      } finally {
        clearTimeout(timer);
        if (current) setBusy(false);
      }
    })();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [db, groupBy, aggregates, filters, search, orderBy, sortDir]);

  useEffect(() => {
    if (result) onDimValuesUpdated(result.groupBy, result.lines.map((r) => String(r[result.groupBy])));
  }, [result, onDimValuesUpdated]);

  async function toggleDetail(value: string, e: React.MouseEvent) {
    e.stopPropagation();
    const request = ++detailRequest.current;
    if (expandedRow === value) {
      setExpandedRow(null);
      return;
    }
    try {
      const detail = await db.getDetail({ ...filters, [shownGroupBy]: value }, search, "", "ASC", 100);
      if (request !== detailRequest.current) return;
      setDetailHeader(detail.header);
      setDetailRows(detail.rows);
      setExpandedRow(value);
    } catch (err: unknown) {
      if (request === detailRequest.current) setQueryError(err instanceof Error ? err.message : String(err));
    }
  }

  function sortReport(measure: string) {
    const sameMeasure = measure === orderBy;
    const newDir = sameMeasure && sortDir === "DESC" ? "ASC" : "DESC";
    setSort({ groupBy, orderBy: measure, sortDir: newDir });
  }

  if (queryError) return <p className="server-error" role="alert">{queryError}</p>;
  if (!result) return busy ? <p className="server-hint" role="status">Running query…</p> : null;
  const { lines, totals, groupBy: shownGroupBy } = result;
  if (lines.length === 0) return null;

  // Compute min/max for bar chart scaling
  const minmax: Record<string, { min: number; max: number; total: number }> = {};
  for (const row of lines) {
    for (const measure of measures) {
      if (!minmax[measure]) {
        minmax[measure] = { min: Infinity, max: -Infinity, total: 0 };
      }
      const val = Number(row[measure]) || 0;
      minmax[measure].min = Math.min(minmax[measure].min, val);
      minmax[measure].max = Math.max(minmax[measure].max, val);
      minmax[measure].total += val;
    }
  }

  const upArrow = "▴";
  const downArrow = "▾";

  return (
    <div className={`report-div${busy ? " report-busy" : ""}`} aria-busy={busy}>
      <table>
        <thead>
          <tr>
            <th
              className="report-heading"
              style={{ minWidth: 200 }}
              onClick={() => sortReport("1")}
            >
              {(labels[shownGroupBy] || shownGroupBy).replace(/_/g, " ")}{" "}
              {(orderBy === "1" || orderBy === groupBy) &&
                (sortDir === "ASC" ? upArrow : downArrow)}
            </th>
            <th className="report-heading" style={{ width: 200 }}></th>
            {measures.map((m, i) => (
              <th
                key={i}
                className={`report-heading${m === "count" ? " count-col" : ""}`}
                onClick={() => sortReport(m)}
              >
                {(labels[m] || m).replace(/_/g, " ")}
                {measureAgg[m] === "AVG" ? <span className="agg-hint"> avg</span> : null}{" "}
                {orderBy === m && (sortDir === "ASC" ? upArrow : downArrow)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lines.map((row, i) => {
            const bm = barMeasure;
            const mval = Number(row[bm]) || 0;
            const neg = Math.max(0, -1 * minmax[bm].min);
            const pos = Math.max(0, minmax[bm].max);

            let pc0Pos = 0;
            let pc0Neg = 0;
            if (mval >= 0 && pos > 0) pc0Pos = (100 * mval) / pos;
            if (mval < 0 && neg > 0) pc0Neg = (100 * -1 * mval) / neg;

            const pcMaxPos = pos + neg > 0 ? (100 * pos) / (pos + neg) : 50;
            const pcMaxNeg = 100 - pcMaxPos;

            const rowValue = String(row[shownGroupBy]);
            const isExpanded = expandedRow === rowValue;
            const colSpan = measures.length + 2;

            return (
              <React.Fragment key={i}>
                <tr
                  className="report-line"
                  onClick={() =>
                    onAddFilter(shownGroupBy, rowValue)
                  }
                >
                  <td>{rowValue === "" ? <span className="blank-value">(blank)</span> : rowValue}</td>
                  <td className="bar-holder">
                    <div className="bar-container">
                      <div style={{ width: `${pcMaxNeg}%` }}>
                        <div
                          className="bar bar-neg"
                          style={{ width: `${Math.round(pc0Neg)}%` }}
                        />
                      </div>
                      <div style={{ width: `${pcMaxPos}%` }}>
                        <div
                          className="bar bar-pos"
                          style={{ width: `${Math.round(pc0Pos)}%` }}
                        />
                      </div>
                    </div>
                  </td>
                  {measures.map((m, j) => (
                    <td
                      key={j}
                      className={`measure-cell${m === "count" ? " count-cell count-col" : ""}`}
                      onClick={m === "count" ? (e) => toggleDetail(rowValue, e) : undefined}
                    >
                      {row[m] === "" || row[m] == null ? "" : formatNumber(Number(row[m]), measureAgg[m] === "AVG")}
                    </td>
                  ))}
                </tr>
                {isExpanded && (
                  <tr className="detail-expand-row">
                    <td colSpan={colSpan}>
                      <div className="detail-fit">
                        <div className="detail-scroll">
                          <table className="detail-inline">
                            <thead>
                              <tr>
                                {detailHeader.map((h, hi) => (
                                  <th key={hi}>{h.replace(/_/g, " ")}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {detailRows.map((dr, di) => (
                                <tr key={di}>
                                  {detailHeader.map((h, dj) => (
                                    <td key={dj}>
                                      {renderCell(String(dr[h] ?? ""), urlColumns[h], imageBases[h])}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
          <tr className="totals-row">
            <td></td>
            <td style={{ textAlign: "right" }}>Totals:</td>
            {measures.map((m, i) => {
              const isAvg = measureAgg[m] === "AVG";
              const val = totals[m] ?? null;
              return (
                <td key={i} className={`measure-cell${m === "count" ? " count-col" : ""}`}>
                  {formatNumber(val, isAvg)}
                </td>
              );
            })}
          </tr>
        </tbody>
      </table>
    </div>
  );
}
