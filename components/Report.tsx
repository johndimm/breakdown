"use client";

import React, { useEffect, useState, useMemo, useRef } from "react";
import { BreakdownDatabase, Filters } from "@/lib/database";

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
  db: BreakdownDatabase;
  groupBy: string;
  measures: string[];
  aggregates: string[];
  measureAgg: Record<string, "SUM" | "AVG">;
  filters: Filters;
  search: string;
  ordinal: boolean;
  labels: Record<string, string>;
  urlColumns: Record<string, "image" | "link">;
  barMeasure: string;
  onAddFilter: (dim: string, value: string) => void;
  onDimValuesUpdated: (dim: string, values: string[]) => void;
}

function renderCell(value: string, colType?: "image" | "link") {
  if (!colType || !value) return value;
  if (colType === "image") {
    return <img src={value} alt="" style={{ maxHeight: 60 }} />;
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
  barMeasure,
  onAddFilter,
  onDimValuesUpdated,
}: ReportProps) {
  const [orderBy, setOrderBy] = useState(ordinal ? "1" : "count");
  const [sortDir, setSortDir] = useState<"ASC" | "DESC">(ordinal ? "ASC" : "DESC");

  // Ordered dimensions (years, ranges) read best in their natural order.
  const prevGroupBy = useRef(groupBy);
  useEffect(() => {
    if (prevGroupBy.current === groupBy) return;
    prevGroupBy.current = groupBy;
    setOrderBy(ordinal ? "1" : "count");
    setSortDir(ordinal ? "ASC" : "DESC");
  }, [groupBy, ordinal]);
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const [detailRows, setDetailRows] = useState<Record<string, string | number>[]>([]);
  const [detailHeader, setDetailHeader] = useState<string[]>([]);

  const lines = useMemo(() => {
    const o = prevGroupBy.current === groupBy ? orderBy : ordinal ? "1" : "count";
    const d = prevGroupBy.current === groupBy ? sortDir : ordinal ? "ASC" : "DESC";
    return db.breakdown(groupBy, aggregates, filters, search, o, d);
  }, [db, groupBy, aggregates, filters, search, orderBy, sortDir, ordinal]);

  const totals = useMemo(
    () => db.totals(aggregates, filters, search, groupBy),
    [db, aggregates, filters, search, groupBy]
  );
  const filterKey = JSON.stringify(filters) + "|" + search;

  const prevQueryKey = useRef("");
  useEffect(() => {
    const key = `${groupBy}|${filterKey}|${orderBy}|${sortDir}`;
    if (key !== prevQueryKey.current) {
      prevQueryKey.current = key;
      setExpandedRow(null);
      const dimVals = lines.map((r) => String(r[groupBy]));
      onDimValuesUpdated(groupBy, dimVals);
    }
  }, [groupBy, filterKey, orderBy, sortDir, lines, onDimValuesUpdated]);

  function toggleDetail(value: string, e: React.MouseEvent) {
    e.stopPropagation();
    if (expandedRow === value) {
      setExpandedRow(null);
      return;
    }
    const result = db.getDetail({ ...filters, [groupBy]: value }, search, "", "ASC", 100);
    setDetailHeader(result.header);
    setDetailRows(result.rows);
    setExpandedRow(value);
  }

  function sortReport(measure: string) {
    const sameMeasure = measure === orderBy;
    const newDir = sameMeasure && sortDir === "DESC" ? "ASC" : "DESC";
    setOrderBy(measure);
    setSortDir(newDir);
  }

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
    <div className="report-div">
      <table>
        <thead>
          <tr>
            <th
              className="report-heading"
              style={{ minWidth: 200 }}
              onClick={() => sortReport("1")}
            >
              {(labels[groupBy] || groupBy).replace(/_/g, " ")}{" "}
              {(orderBy === "1" || orderBy === groupBy) &&
                (sortDir === "ASC" ? upArrow : downArrow)}
            </th>
            <th className="report-heading" style={{ width: 200 }}></th>
            {measures.map((m, i) => (
              <th
                key={i}
                className="report-heading"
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

            const rowValue = String(row[groupBy]);
            const isExpanded = expandedRow === rowValue;
            const colSpan = measures.length + 2;

            return (
              <React.Fragment key={i}>
                <tr
                  className="report-line"
                  onClick={() =>
                    onAddFilter(groupBy, rowValue)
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
                      className={`measure-cell${m === "count" ? " count-cell" : ""}`}
                      onClick={m === "count" ? (e) => toggleDetail(rowValue, e) : undefined}
                    >
                      {row[m] === "" || row[m] == null ? "" : formatNumber(Number(row[m]), measureAgg[m] === "AVG")}
                    </td>
                  ))}
                </tr>
                {isExpanded && (
                  <tr className="detail-expand-row">
                    <td colSpan={colSpan}>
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
                                  {renderCell(String(dr[h] ?? ""), urlColumns[h])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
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
                <td key={i} className="measure-cell">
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
