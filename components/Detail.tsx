"use client";

import React, { useLayoutEffect, useState } from "react";
import type { Filters } from "@/lib/database";
import type { BreakdownSource } from "@/lib/source";
import { resolveImage } from "@/lib/resolve-image";

interface DetailProps {
  db: BreakdownSource;
  filters: Filters;
  search: string;
  urlColumns: Record<string, "image" | "link">;
  imageBases: Record<string, string>;
  /** The most rows that can be fetched or downloaded (server databases). */
  maxRows?: number;
}

function renderCell(value: string, colType?: "image" | "link", imageBase?: string) {
  if (!colType || !value) return value;
  if (colType === "image") {
    return <img src={resolveImage(value, imageBase)} alt="" style={{ maxHeight: 80 }} />;
  }
  return <a href={value} target="_blank" rel="noopener noreferrer">link</a>;
}

export default function Detail({ db, filters, search, urlColumns, imageBases, maxRows }: DetailProps) {
  const [header, setHeader] = useState<string[]>([]);
  const [rows, setRows] = useState<Record<string, string | number>[]>([]);
  const [limit, setLimit] = useState(100);
  const [orderBy, setOrderBy] = useState("");
  const [sortDir, setSortDir] = useState<"ASC" | "DESC">("DESC");

  const [error, setError] = useState("");

  useLayoutEffect(() => {
    let current = true;
    (async () => {
      try {
        const result = await db.getDetail(filters, search, orderBy, sortDir, limit);
        if (!current) return;
        setHeader(result.header);
        setRows(result.rows);
        setError("");
      } catch (err: unknown) {
        if (current) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      current = false;
    };
  }, [db, filters, search, orderBy, sortDir, limit]);

  function sortBy(column: string) {
    const sameColumn = column === orderBy;
    const newDir = sameColumn && sortDir === "DESC" ? "ASC" : "DESC";
    setOrderBy(column);
    setSortDir(newDir);
  }

  function showMore() {
    setLimit((prev) => prev + 100);
  }

  async function downloadCSV() {
    let result;
    try {
      result = await db.getDetail(filters, search, orderBy, sortDir, maxRows ?? 100000000);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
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

  if (error) return <p className="server-error" role="alert">{error}</p>;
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
                <td key={j}>{renderCell(String(row[h] ?? ""), urlColumns[h], imageBases[h])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="download-row">
        <button onClick={showMore}>+100</button>
        <button onClick={downloadCSV}>{maxRows ? `Download (up to ${maxRows.toLocaleString()} rows)` : "Download"}</button>
      </div>
    </div>
  );
}
