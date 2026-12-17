"use client";

import React, { useEffect, useState, useCallback } from "react";
import { BreakdownDatabase, Filters } from "@/lib/database";

interface DetailProps {
  db: BreakdownDatabase;
  filters: Filters;
  search: string;
  urlColumns: Record<string, "image" | "link">;
}

function renderCell(value: string, colType?: "image" | "link") {
  if (!colType || !value) return value;
  if (colType === "image") {
    return <img src={value} alt="" style={{ maxHeight: 80 }} />;
  }
  return <a href={value} target="_blank" rel="noopener noreferrer">link</a>;
}

export default function Detail({ db, filters, search, urlColumns }: DetailProps) {
  const [header, setHeader] = useState<string[]>([]);
  const [rows, setRows] = useState<Record<string, string | number>[]>([]);
  const [limit, setLimit] = useState(100);
  const [orderBy, setOrderBy] = useState("");
  const [sortDir, setSortDir] = useState<"ASC" | "DESC">("DESC");

  const runQuery = useCallback(() => {
    const result = db.getDetail(filters, search, orderBy, sortDir, limit);
    setHeader(result.header);
    setRows(result.rows);
  }, [db, filters, search, orderBy, sortDir, limit]);

  useEffect(() => {
    runQuery();
  }, [runQuery]);

  function sortBy(column: string) {
    const sameColumn = column === orderBy;
    const newDir = sameColumn && sortDir === "DESC" ? "ASC" : "DESC";
    setOrderBy(column);
    setSortDir(newDir);
  }

  function showMore() {
    setLimit((prev) => prev + 100);
  }

  function downloadCSV() {
    const result = db.getDetail(filters, search, orderBy, sortDir, 100000000);
    const csvHeader = result.header.join("\t");
    const csvRows = result.rows
      .map((r) => result.header.map((h) => r[h]).join("\t"))
      .join("\n");
    const csv = csvHeader + "\n" + csvRows;
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "breakdown_export.csv";
    link.click();
  }

  const upArrow = "▴";
  const downArrow = "▾";

  if (header.length === 0) return null;

  return (
    <div className="detail-div">
      <table>
        <thead>
          <tr>
            {header.map((h, i) => (
              <th
                key={i}
                className="detail-heading"
                onClick={() => sortBy(h)}
              >
                {h.replace(/_/g, " ")}{" "}
                {orderBy === h && (sortDir === "ASC" ? upArrow : downArrow)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {header.map((h, j) => (
                <td key={j}>{renderCell(String(row[h] ?? ""), urlColumns[h])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="download-row">
        <button onClick={showMore}>+100</button>
        <button onClick={downloadCSV}>Download</button>
      </div>
    </div>
  );
}
