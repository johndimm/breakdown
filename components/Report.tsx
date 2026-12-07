"use client";

import React, { useEffect, useState, useMemo, useRef } from "react";
import { BreakdownDatabase } from "@/lib/database";

function formatNumber(num: number | null, isAvg?: boolean): string {
  if (num == null) return "0";
  if (isAvg) {
    return num.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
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
  whereClause: string;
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
  whereClause,
  urlColumns,
  barMeasure,
  onAddFilter,
  onDimValuesUpdated,
}: ReportProps) {
  const [orderBy, setOrderBy] = useState("count");
  const [sortDir, setSortDir] = useState<"ASC" | "DESC">("DESC");
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const [detailRows, setDetailRows] = useState<Record<string, string | number>[]>([]);
  const [detailHeader, setDetailHeader] = useState<string[]>([]);

  const lines = useMemo(() => {
    return db.breakdown(groupBy, aggregates, whereClause, orderBy, sortDir);
  }, [db, groupBy, aggregates, whereClause, orderBy, sortDir]);

  const prevQueryKey = useRef("");
  useEffect(() => {
    const key = `${groupBy}|${whereClause}|${orderBy}|${sortDir}`;
    if (key !== prevQueryKey.current) {
      prevQueryKey.current = key;
      setExpandedRow(null);
      const dimVals = lines.map((r) => String(r[groupBy]));
      onDimValuesUpdated(groupBy, dimVals);
    }
  }, [groupBy, whereClause, orderBy, sortDir, lines, onDimValuesUpdated]);

  function toggleDetail(value: string, e: React.MouseEvent) {
    e.stopPropagation();
    if (expandedRow === value) {
      setExpandedRow(null);
      return;
    }
    const filterClause = `"${groupBy}" = '${value.replace(/'/g, "''")}'`;
    const fullWhere = whereClause ? `${whereClause} AND ${filterClause}` : filterClause;
    const result = db.getDetail(fullWhere, "", "ASC", 100);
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
              {groupBy.replace(/_/g, " ")}{" "}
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
                {m.replace(/_/g, " ")}{" "}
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
                  <td>{rowValue}</td>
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
                      {formatNumber(Number(row[m]), measureAgg[m] === "AVG")}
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
              const val = minmax[m]
                ? isAvg
                  ? minmax[m].total / lines.length
                  : minmax[m].total
                : 0;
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
