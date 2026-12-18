"use client";

import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import Papa from "papaparse";
import { parseSQLite, setWasmUrl, detectFormat, readFile, loadOverrides, saveOverrides } from "dataset-reader";
import type { Overrides } from "dataset-reader";
import { OpenPage } from "dataset-reader/reader/open-page.js";
import { BreakdownDatabase, DatasetMeta, Filters, ETC, baseOf, getWasmUrl } from "@/lib/database";
import Banner from "./Banner";
import Dimension from "./Dimension";
import Report from "./Report";
import Detail from "./Detail";
import Footer from "./Footer";

// Dimensions with more distinct values than this are hidden until the
// selection narrows them down.
const MAX_DIMENSION_CARDINALITY = 500;

function isVisible(meta: DatasetMeta, dim: string, counts: Record<string, number>, filters: Filters, groupBy: string) {
  if (filters[dim] != null) return true;
  if (dim.endsWith(ETC) && meta.multiValueColumns.has(baseOf(dim))) {
    if (filters[baseOf(dim)] == null) return false;
  }
  const c = counts[dim] || 0;
  if (c > MAX_DIMENSION_CARDINALITY) return false;
  // A dimension with a single value has nothing to break down.
  if (c <= 1 && dim !== groupBy) return false;
  return true;
}

function bestGroupBy(meta: DatasetMeta, counts: Record<string, number>, filters: Filters, exclude?: string) {
  return (
    meta.dimensions.find(
      (d) => d !== exclude && filters[d] == null && !d.endsWith(ETC) && (counts[d] || 0) > 1 && (counts[d] || 0) <= MAX_DIMENSION_CARDINALITY
    ) || ""
  );
}

interface BreakdownProps {
  csvUrl?: string;
  imageBaseUrl?: string;
  directCsvUrl?: string;
  directDbUrl?: string;
  title?: string;
  viewSql?: string;
  hideImport?: boolean;
}

export default function Breakdown({ csvUrl, imageBaseUrl, directCsvUrl, directDbUrl, title: initialTitle, viewSql, hideImport }: BreakdownProps) {
  const dbRef = useRef<BreakdownDatabase>(new BreakdownDatabase());
  const [meta, setMeta] = useState<DatasetMeta | null>(null);
  const [loading, setLoading] = useState(!!(csvUrl || directCsvUrl || directDbUrl));
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState(initialTitle);
  // Rows as read, before analysis, so schema edits can be re-applied.
  const rawRef = useRef<{ rows: Record<string, string>[]; sql?: string; table?: string } | null>(null);
  const [source, setSource] = useState<{ name?: string; url?: string; sql?: string; table?: string } | null>(null);
  const [overrides, setOverrides] = useState<Overrides>({});

  const [groupBy, setGroupBy] = useState("");
  const [filters, setFilters] = useState<Filters>({});
  const [lastFilter, setLastFilter] = useState<string | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [dimValues, setDimValues] = useState<Record<string, string[]>>({});
  const [showSummary, setShowSummary] = useState(true);
  const [showImport, setShowImport] = useState(false);
  const [barMeasure, setBarMeasure] = useState("count");
  const [searchText, setSearchText] = useState("");
  const [activeSearch, setActiveSearch] = useState("");

  // MySQL connection
  const [mysqlForm, setMysqlForm] = useState({
    host: "localhost",
    port: "3306",
    user: "",
    password: "",
    database: "",
    query: "",
  });

  const refreshCounts = useCallback(
    (dimensions: string[]) => {
      const newCounts = dbRef.current.queryCounts(dimensions, filters, activeSearch);
      setCounts(newCounts);
      return newCounts;
    },
    [filters, activeSearch]
  );

  const resetForNewData = useCallback(() => {
    const newMeta = dbRef.current.meta;
    if (!newMeta) throw new Error("No data found");
    const initialCounts = dbRef.current.queryCounts(newMeta.dimensions, {}, "");
    setCounts(initialCounts);
    setMeta(newMeta);
    setGroupBy(bestGroupBy(newMeta, initialCounts, {}) || newMeta.dimensions[0] || "");
    setFilters({});
    setLastFilter(null);
    setDimValues({});
    setActiveSearch("");
    setSearchText("");
    setShowImport(false);
  }, []);

  const overridesKey = (src: { name?: string; url?: string } | null) => (src ? src.url || (src.name ? "file:" + src.name : "") : "");

  // A new dataset: remember the raw rows and apply any saved schema edits.
  const loadRows = useCallback(
    async (rows: Record<string, string>[], sourceSql?: string, table?: string, src?: { name?: string; url?: string }) => {
      const s = { ...(src || {}), sql: sourceSql, table };
      const ov = loadOverrides(overridesKey(s));
      rawRef.current = { rows, sql: sourceSql, table };
      setSource(s);
      setOverrides(ov);
      await dbRef.current.loadRows(rows, { imageBaseUrl, viewSql: sourceSql, overrides: ov });
      resetForNewData();
    },
    [imageBaseUrl, resetForNewData]
  );

  // Schema edits from the Open page: re-run the analysis and reload.
  async function applyOverrides(ov: Overrides) {
    const raw = rawRef.current;
    if (!raw) return;
    saveOverrides(overridesKey(source), ov);
    setOverrides(ov);
    setLoading(true);
    try {
      await dbRef.current.loadRows(raw.rows, { imageBaseUrl, viewSql: raw.sql, overrides: ov });
      resetForNewData();
    } catch (err: unknown) {
      setError("Error applying changes: " + (err instanceof Error ? err.message : String(err)));
    } finally {
      setLoading(false);
    }
  }

  const loadData = useCallback(
    async (csvText: string, src?: { name?: string; url?: string }, sql?: string) => {
      setLoading(true);
      setError(null);

      try {
        const parsed = Papa.parse<Record<string, string>>(csvText, {
          header: true,
          skipEmptyLines: true,
        });

        if (parsed.errors.length > 0 && parsed.data.length === 0) {
          setError("Failed to parse CSV: " + parsed.errors[0].message);
          setLoading(false);
          return;
        }
        await loadRows(parsed.data, sql, undefined, src);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Unknown error";
        setError("Error loading data: " + message);
      } finally {
        setLoading(false);
      }
    },
    [loadRows]
  );

  const loadSqlite = useCallback(
    async (buffer: ArrayBuffer, src?: { name?: string; url?: string }) => {
      setLoading(true);
      setError(null);
      try {
        setWasmUrl(new URL(getWasmUrl(), window.location.href).href);
        const result = await parseSQLite(buffer);
        await loadRows(result.rows, result.sql, result.source, src);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Unknown error";
        setError("Error loading database: " + message);
      } finally {
        setLoading(false);
      }
    },
    [loadRows]
  );

  // Fetch CSV from URL (proxied for cross-origin, direct for same-origin)
  useEffect(() => {
    const url = directCsvUrl || csvUrl;
    if (!url) return;
    setLoading(true);
    const fetchUrl = directCsvUrl ? url : `/api/fetch-csv?url=${encodeURIComponent(url)}`;
    const isSqlite = detectFormat(url) === "sqlite";
    const src = { url, name: initialTitle || url };
    fetch(fetchUrl)
      .then((res): Promise<ArrayBuffer | string> => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return isSqlite ? res.arrayBuffer() : res.text();
      })
      .then((body: ArrayBuffer | string) => {
        if (isSqlite) return loadSqlite(body as ArrayBuffer, src);
        return loadData(body as string, src, viewSql);
      })
      .catch((err) => {
        setError(`Failed to fetch data: ${err.message}`);
        setLoading(false);
      });
  }, [csvUrl, directCsvUrl, viewSql, initialTitle, loadData, loadSqlite]);

  // Refresh counts when the selection changes, and move groupBy if it no longer makes sense.
  useEffect(() => {
    if (!meta) return;
    const newCounts = refreshCounts(meta.dimensions);
    const c = newCounts[groupBy] || 0;
    const ok = groupBy && (filters[groupBy] != null || (c > 1 && c <= MAX_DIMENSION_CARDINALITY));
    if (!ok) {
      const next = bestGroupBy(meta, newCounts, filters);
      if (next && next !== groupBy) setGroupBy(next);
    }
  }, [meta, filters, activeSearch, refreshCounts, groupBy]);

  function addFilter(dim: string, value: string) {
    const nextFilters = { ...filters, [dim]: value };
    if (!dimValues[dim] || !dimValues[dim].includes(value)) {
      const vals = dbRef.current.getDistinctValues(dim, { ...filters, [dim]: undefined as unknown as string }, activeSearch);
      setDimValues((prev) => ({ ...prev, [dim]: vals }));
    }
    setFilters(nextFilters);
    setLastFilter(dim);

    // Selecting a value of the grouped dimension: move on to another dimension.
    if (dim === groupBy && meta) {
      const newCounts = dbRef.current.queryCounts(meta.dimensions, nextFilters, activeSearch);
      const etcDim = baseOf(dim) + ETC;
      if (meta.multiValueColumns.has(baseOf(dim)) && nextFilters[etcDim] == null && (newCounts[etcDim] || 0) > 1) {
        setGroupBy(etcDim);
      } else {
        const best = bestGroupBy(meta, newCounts, nextFilters, dim);
        if (best) setGroupBy(best);
      }
    }
  }

  function removeFilter(dim: string) {
    setFilters((prev) => {
      const next = { ...prev };
      delete next[dim];
      const etcDim = dim + ETC;
      if (next[etcDim] != null) delete next[etcDim];
      return next;
    });
    if (lastFilter === dim || lastFilter === dim + ETC) setLastFilter(null);
  }

  function slideDim(dim: string, currentValue: string, direction: number) {
    const vals = dimValues[dim] || [];
    const idx = vals.indexOf(currentValue);
    if (idx === -1) return;
    const newIdx = (idx + direction + vals.length) % vals.length;
    addFilter(dim, vals[newIdx]);
  }

  const handleDimValuesUpdated = useCallback(
    (dim: string, values: string[]) => {
      setDimValues((prev) => {
        if (prev[dim] && prev[dim].length > values.length) return prev;
        return { ...prev, [dim]: values };
      });
    },
    []
  );

  function handleSearch() {
    setActiveSearch(searchText);
  }

  // Fetch SQLite database from URL
  useEffect(() => {
    if (!directDbUrl) return;
    setLoading(true);
    fetch(directDbUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.arrayBuffer();
      })
      .then((buffer) => loadSqlite(buffer, { url: directDbUrl, name: initialTitle || directDbUrl }))
      .catch((err) => {
        setError(`Failed to fetch database: ${err.message}`);
        setLoading(false);
      });
  }, [directDbUrl, initialTitle, loadSqlite]);

  async function openFile(file: File) {
    setTitle(file.name.replace(/\.[^.]+$/, ""));
    setLoading(true);
    setError(null);
    try {
      setWasmUrl(new URL(getWasmUrl(), window.location.href).href);
      const result = await readFile(file);
      await loadRows(result.rows, result.sql, result.source, { name: file.name });
    } catch (err: unknown) {
      setError(`Could not read ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }

  function openUrl(url: string, name?: string, imgBase?: string) {
    const p = new URLSearchParams({ url });
    if (name) p.set("title", name);
    if (imgBase) p.set("imageBaseUrl", imgBase);
    window.location.href = `/?${p.toString()}`;
  }

  async function mysqlQuery(query: string): Promise<string> {
    const res = await fetch("/api/mysql-query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        host: mysqlForm.host,
        port: parseInt(mysqlForm.port) || 3306,
        user: mysqlForm.user,
        password: mysqlForm.password,
        database: mysqlForm.database,
        query,
      }),
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return res.text();
  }

  async function handleMysqlConnect() {
    if (!mysqlForm.query.trim()) {
      setError("Enter a SQL query.");
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const text = await mysqlQuery(mysqlForm.query);
      setTitle(mysqlForm.database || "MySQL");
      await loadData(text, { name: `mysql:${mysqlForm.database}:${mysqlForm.query}` });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Unknown error";
      setError(`MySQL error: ${message}`);
      setLoading(false);
    }
  }

  const aggregates = useMemo(
    () => meta?.measures.filter((m) => m !== "count") || [],
    [meta]
  );
  const pageTitle = title || "Breakdown";
  const description = meta
    ? `${dbRef.current.getTotalRows({}, "").toLocaleString()} rows, ${meta.dimensions.filter((d) => !d.endsWith(ETC)).length} dimensions, ${aggregates.length} measures`
    : "";

  function goHome() {
    setShowImport(true);
  }

  function goExplore() {
    setShowImport(false);
  }

  const page = (!meta && !loading) || showImport ? "import" as const : "explore" as const;

  const banner = (
    <Banner
      title={pageTitle}
      description={description}
      searchText={searchText}
      onSearchChange={setSearchText}
      onSearch={handleSearch}
      showSummary={showSummary}
      onToggleSummary={() => setShowSummary(!showSummary)}
      onGoHome={goHome}
      onGoExplore={goExplore}
      hasData={!!meta}
      page={page}
      hideImport={hideImport}
    />
  );

  const mysqlSource = (
    <div className="dsr-card">
      <h3>From a MySQL database</h3>
      <div className="mysql-form">
        <div className="mysql-row">
          <input
            type="text"
            placeholder="Host"
            value={mysqlForm.host}
            onChange={(e) => setMysqlForm((f) => ({ ...f, host: e.target.value }))}
          />
          <input
            type="text"
            placeholder="Port"
            value={mysqlForm.port}
            onChange={(e) => setMysqlForm((f) => ({ ...f, port: e.target.value }))}
            style={{ width: 70 }}
          />
        </div>
        <div className="mysql-row">
          <input
            type="text"
            placeholder="User"
            value={mysqlForm.user}
            onChange={(e) => setMysqlForm((f) => ({ ...f, user: e.target.value }))}
          />
          <input
            type="password"
            placeholder="Password"
            value={mysqlForm.password}
            onChange={(e) => setMysqlForm((f) => ({ ...f, password: e.target.value }))}
          />
        </div>
        <input
          type="text"
          placeholder="Database"
          value={mysqlForm.database}
          onChange={(e) => setMysqlForm((f) => ({ ...f, database: e.target.value }))}
        />
        <textarea
          placeholder="SELECT * FROM my_table"
          value={mysqlForm.query}
          onChange={(e) => setMysqlForm((f) => ({ ...f, query: e.target.value }))}
          rows={2}
        />
        <button className="connect-btn" onClick={handleMysqlConnect}>
          Connect &amp; Load
        </button>
      </div>
    </div>
  );

  const appSettings = meta ? (
    <>
      <h3>Breakdown</h3>
      <label>
        Bar chart based on:{" "}
        <select value={barMeasure} onChange={(e) => setBarMeasure(e.target.value)}>
          {aggregates.map((m) => (
            <option key={m} value={m}>{(meta.labels[m] || m).replace(/_/g, " ")}</option>
          ))}
          <option value="count">count</option>
        </select>
      </label>
      {source?.sql && (
        <button
          className="dsr-btn"
          style={{ marginLeft: 16 }}
          onClick={() => {
            const csv = dbRef.current.exportViewCsv();
            if (!csv) return;
            const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `${title || "data"}.csv`;
            a.click();
            URL.revokeObjectURL(url);
          }}
        >
          Download the joined table as CSV
        </button>
      )}
    </>
  ) : null;

  // The Open page: choose a dataset, review the analysis, edit the schema.
  if ((!meta && !loading) || showImport) {
    return (
      <div className="breakdown-app">
        {banner}
        <OpenPage
          app="breakdown"
          analysis={meta ? dbRef.current.analysis : null}
          source={source}
          overrides={overrides}
          loading={loading}
          error={error}
          onOpenUrl={openUrl}
          onOpenFile={openFile}
          onApply={applyOverrides}
          onExplore={goExplore}
          extraSources={hideImport ? undefined : mysqlSource}
          appSettings={appSettings}
          hideSources={hideImport}
        />
        <Footer />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="breakdown-app">
        {banner}
        <div className="loading">
          <div className="spinner" />
          <p>Loading data...</p>
        </div>
        <Footer />
      </div>
    );
  }

  if (error) {
    return (
      <div className="breakdown-app">
        {banner}
        <div className="error-screen">
          <h2>Error</h2>
          <p>{error}</p>
          <button onClick={() => { setError(null); setMeta(null); }}>
            Try again
          </button>
        </div>
        <Footer />
      </div>
    );
  }

  if (!meta) return null;

  return (
    <div className="breakdown-app">
      {banner}

      <div className="content">
        <div className="dimensions-div">
          {meta.dimensions
            .filter((dim) => isVisible(meta, dim, counts, filters, groupBy))
            .map((dim) => (
            <Dimension
              key={dim}
              name={dim}
              label={meta.labels[dim]}
              count={counts[dim] || 0}
              isGroupBy={dim === groupBy}
              selectedValue={filters[dim] ?? null}
              dimValues={dimValues[dim] || []}
              lastFilter={lastFilter}
              title=""
              onSetGroupBy={() => setGroupBy(dim)}
              onAddFilter={addFilter}
              onRemoveFilter={removeFilter}
              onSlideDim={slideDim}
            />
          ))}
        </div>

        <div className="main-panel">
          {showSummary ? (
            <Report
              db={dbRef.current}
              groupBy={groupBy}
              measures={meta.measures}
              aggregates={aggregates}
              measureAgg={meta.measureAgg}
              filters={filters}
              search={activeSearch}
              ordinal={meta.ordinal.has(groupBy)}
              labels={meta.labels}
              urlColumns={meta.urlColumns}
              barMeasure={barMeasure}
              onAddFilter={addFilter}
              onDimValuesUpdated={handleDimValuesUpdated}
            />
          ) : (
            <Detail db={dbRef.current} filters={filters} search={activeSearch} urlColumns={meta.urlColumns} />
          )}
        </div>
      </div>
      <Footer />
    </div>
  );
}
